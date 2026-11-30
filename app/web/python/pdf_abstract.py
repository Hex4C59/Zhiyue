"""从本地 PDF 首页起抽取摘要正文，供书目服务未收录的文献按内容检索。

只处理有文字层的 PDF：扫描件返回 no-text，不做 OCR。
抽取结果的来源标记为 pdf，优先级低于书目服务。
"""
from __future__ import annotations

import json
import re
import statistics
import subprocess
import sys
import tempfile
import shutil
from pathlib import Path

HEADING_KEYS = {'abstract', '摘要'}
TERMINATOR_KEYS = {'1introduction', 'introduction', 'keywords', 'indexterms', 'ccsconcepts', '关键词'}
ARXIV_WATERMARK = re.compile(r'^arxiv:\s*\d{4}\.\d{4,5}(?:v\d+)?', re.I)
MIN_LENGTH, MAX_LENGTH = 200, 4000
MIN_EN_WORDS, MIN_ZH_CHARS = 30, 60
MIN_AVG_WORD_LEN = 3.0
# OCR 结果进入检索前需通过更严的门槛：扫描件识别容易产生臆造内容。
OCR_MIN_LENGTH, OCR_MAX_LENGTH = 300, 3000
OCR_MIN_WORDS, OCR_MIN_AVG_LEN = 40, 3.2
OCR_MIN_STOPS = 3
STOPWORDS = {'the', 'of', 'and', 'that', 'with'}
MIN_PAGE_CHARS = 50
CJK = re.compile(r'[\u3400-\u9fff]')


def heading_key(value):
    """去掉空白与标点后比较标题词，兼容 `摘 要` 与 `1. Introduction` 等写法。"""
    return re.sub(r'[^a-z0-9\u3400-\u9fff]', '', value.lower())


def line_text(chars):
    """按字符坐标重新切词：字距明显大于本行常见间距时插入空格。

    部分 PDF 的词内字距为 0，pdfplumber 会把整句并成一个 word，
    因此必须在字符层面重建空格。
    """
    ordered = sorted(chars, key=lambda item: float(item['x0']))
    if not ordered:
        return ''
    gaps = [float(b['x0']) - float(a['x1']) for a, b in zip(ordered, ordered[1:])]
    positive = [gap for gap in gaps if gap > 0]
    median = statistics.median(positive) if positive else 0
    parts = [ordered[0].get('text', '')]
    for previous, current in zip(ordered, ordered[1:]):
        gap = float(current['x0']) - float(previous['x1'])
        # 行内间隙全为 0 时退化为按字符宽度的一半判断。
        threshold = median * 2.5 if median > 0 else max(0.5, float(previous.get('width') or 0) * 0.5)
        if gap > threshold:
            parts.append(' ')
        parts.append(current.get('text', ''))
    return ''.join(parts)


def merge_hyphenation(lines):
    """行尾连字符后接小写字母时合并断字；后接大写时保留连字符，避免拆坏专名。"""
    merged = []
    for line in lines:
        text = line.strip()
        if not text:
            continue
        if merged and merged[-1].endswith('-') and text[0].islower():
            merged[-1] = merged[-1][:-1] + text
            continue
        merged.append(text)
    # 行内断字：词后直接跟连字符再接小写字母时拼接，如 frame-level 保持，
    # 但 frame-\nlevel 已在上面处理；此步只处理同一行内的伪断字。
    return merged


def clean_text(lines):
    """合并空白与行内断字，并剔除水印与纯页码行。"""
    kept = []
    for line in lines:
        text = line.strip()
        if not text or ARXIV_WATERMARK.match(text) or re.fullmatch(r'\d{1,4}', text):
            continue
        kept.append(text)
    joined = ' '.join(kept)
    # 行内被空格拆开的断字："frame- level" -> "framelevel"，保留真正的复合词。
    joined = re.sub(r'([a-z]{2,})- ([a-z]{2,})', lambda m: m.group(1) + m.group(2), joined)
    return re.sub(r'\s+', ' ', joined).strip()


def meets_quality(text):
    """要求足够的英文词数且词长正常，或足够的中文字符数。

重复的短串（如 "ab ab ab"）词数虽多但平均词长不足，不算合格摘要。
    """
    words = re.findall(r"[A-Za-z][A-Za-z'-]+", text)
    if len(CJK.findall(text)) >= MIN_ZH_CHARS:
        return True
    if len(words) < MIN_EN_WORDS:
        return False
    return sum(len(word) for word in words) / len(words) >= MIN_AVG_WORD_LEN


def normalize_abstract_text(lines):
    """在已换行的文本中定位摘要段；不满足长度与内容门槛时不产出文本。"""
    merged = merge_hyphenation(lines)
    # 允许 Abstract 前后有其他内容；中文标题去空格后精确比对 ``摘要``。
    start = next((i for i, line in enumerate(merged)
                  if 'abstract' in heading_key(line) or heading_key(line) == '摘要'), None)
    if start is None:
        return {'status': 'no-heading'}
    body = []
    for line in merged[start + 1:]:
        key = heading_key(line)
        if key in TERMINATOR_KEYS or re.match(r'^\d+\.?\s*(introduction|keywords|indexterms|ccsconcepts|关键词)', key):
            break
        body.append(line)
    text = clean_text(body)[:MAX_LENGTH].strip()
    if len(text) < MIN_LENGTH:
        return {'status': 'too-short'}
    if not meets_quality(text):
        return {'status': 'too-short'}
    return {'status': 'ok', 'abstract': text}


def row_text(ordered):
    """行内切词：词内间隙通常是 0，词间约为一个空格宽。

取正间隙的最小值为词间宽度，阈值放在 0 与该值之间；若同一行存在多种字距，
用中位数兜底。这个阈值比“中位数乘倍数”稳定：L028 这类词内间隙为 0 的 PDF，
中位数会被词间间隙抬高，倍数法反而把空格全吞掉。
    """
    if not ordered:
        return ''
    gaps = [float(b['x0']) - float(a['x1']) for a, b in zip(ordered, ordered[1:])]
    positive = [gap for gap in gaps if gap > 0.3]
    if positive:
        word_gap = min(statistics.median(positive), min(positive))
        threshold = word_gap * 0.5
    else:
        # 整行无正间隙时按字符宽度的一半判断。
        widths = [float(c.get('width') or 0) for c in ordered]
        threshold = max(0.5, (statistics.median(widths) if widths else 4.0) * 0.5)
    parts = [ordered[0].get('text', '')]
    for previous, current in zip(ordered, ordered[1:]):
        if float(current['x0']) - float(previous['x1']) > threshold:
            parts.append(' ')
        parts.append(current.get('text', ''))
    return ''.join(parts).strip()


def split_columns(chars, width):
    """双栏页面按 x 坐标分成左右两栏；单栏时原样返回。

标题、作者和通栏段落会跨越中线，因此不能用“跨界字符”判断。
改用两侧字符量占比：两侧都超过 25% 且中部存在空带，才视为双栏。
    """
    middle = width / 2
    if len(chars) < 200:
        return [chars]
    centers = [float(c['x0']) + float(c['width']) / 2 for c in chars]
    left = sum(1 for x in centers if x < middle)
    right = len(centers) - left
    if min(left, right) < len(chars) * 0.25:
        return [chars]
    # 检查中线附近是否有明显空带，避免把居中排版的单栏误切。
    near = sum(1 for x in centers if abs(x - middle) < width * 0.02)
    if near > len(chars) * 0.05:
        return [chars]
    return [[c for c, x in zip(chars, centers) if x < middle],
            [c for c, x in zip(chars, centers) if x >= middle]]


def page_columns(sheet):
    """返回按阅读顺序排列的栏，每栏是一组行文本。"""
    chars = [c for c in sheet.chars if c.get('text')]
    if not chars:
        return []
    tolerance = max(1.0, float(sheet.height) * 0.005)
    columns = []
    for column in split_columns(chars, float(sheet.width)):
        rows = []
        for char in sorted(column, key=lambda c: (float(c['top']), float(c['x0']))):
            top = float(char['top'])
            if rows and abs(top - rows[-1]['top']) <= tolerance:
                rows[-1]['chars'].append(char)
            else:
                rows.append({'top': top, 'chars': [char]})
        lines = [row_text(sorted(row['chars'], key=lambda c: float(c['x0']))) for row in rows]
        lines = [text for text in lines if text]
        if lines:
            columns.append(lines)
    return columns


def meets_ocr_quality(text):
    """OCR 专用门槛：比文字层更严，宁留空也不写入可能是幻觉的文本。

除长度与词数外，还要求出现常见虚词且有多处句末标点：
模型臆造的内容往往缺少自然句读。
    """
    if not OCR_MIN_LENGTH <= len(text) <= OCR_MAX_LENGTH:
        return False
    words = re.findall(r"[A-Za-z][A-Za-z'-]+", text)
    if len(words) < OCR_MIN_WORDS:
        return False
    if sum(len(word) for word in words) / len(words) < OCR_MIN_AVG_LEN:
        return False
    lowered = {word.lower() for word in words}
    if not (lowered & STOPWORDS):
        return False
    return len(re.findall(r'[.!?](?:\s|$)', text)) >= OCR_MIN_STOPS


def page_lines(sheet):
    """按阅读顺序展平所有栏，主要供调试与全页搜索。"""
    return [line for column in page_columns(sheet) for line in column]


def extract_abstract(path, max_pages=3):
    """逐页查找摘要段；返回 status、摘要正文（仅 ok 时）与页码。"""
    try:
        import pdfplumber
    except ImportError:
        raise RuntimeError('摘要抽取需要 pdfplumber，请安装程序的 Python 依赖。') from None
    with pdfplumber.open(str(path), password='') as document:
        pages = document.pages[:max(1, min(int(max_pages), 5))]
        if not pages or sum(len(page.chars) for page in pages[:1]) < MIN_PAGE_CHARS:
            return {'status': 'no-text', 'page': 1}
        saw_heading = False
        for index, sheet in enumerate(pages, start=1):
            # 每栏独立定位摘要，避免左右栏交错拼接。
            for lines in page_columns(sheet) or [[]]:
                result = normalize_abstract_text(lines)
                if result['status'] == 'ok':
                    return {'status': 'ok', 'abstract': result['abstract'], 'page': index}
                saw_heading = saw_heading or result['status'] == 'too-short'
        return {'status': 'too-short' if saw_heading else 'no-heading', 'page': 1}


def first_section_body(lines):
    """无 Abstract 标记时的兜底：取首个标题后、到下一个章节标题前的正文段落。

部分期刊（如 Ekman 1992）不标 Abstract，摘要直接跟在作者信息之后。
跳过作者与机构行：真正的摘要段通常较长且含句末标点。
只在 OCR 路径使用，且仍需通过 meets_ocr_quality。
    """
    started = False
    body = []
    for line in lines:
        stripped = line.strip()
        if not stripped:
            continue
        if not started:
            # 首个短行视为标题；标题行通常不含句末标点。
            if len(stripped) < 80 and not re.search(r'[.!?]$', stripped):
                started = True
            continue
        if re.match(r'^(\d+\.?\s*)?(introduction|background|keywords|index terms|references)\b',
                    stripped, re.I):
            break
        body.append(stripped)
    # 去掉开头的作者/机构行：首个含句末标点且长度 ≥ 120 的段落起始。
    for index, line in enumerate(body):
        if len(line) >= 120 and re.search(r'[.!?]', line):
            return body[index:]
    return body


def extract_abstract_via_ocr(path, mineru, workdir=None, timeout=180):
    """用 MinerU 对首页做 OCR，仅当没有可用文字层时使用。

    OCR 结果需通过 meets_ocr_quality 才会返回 ok；否则返回 too-short 且不带正文。
    """
    if not mineru:
        return {'status': 'ocr-unavailable', 'page': 1}
    executable = Path(mineru)
    if not executable.is_file():
        return {'status': 'ocr-unavailable', 'page': 1}
    base = Path(workdir) if workdir else Path(tempfile.mkdtemp(prefix='zhiyue-ocr-'))
    created = workdir is None
    output = base / 'mineru-out'
    try:
        output.mkdir(parents=True, exist_ok=True)
        env = {'PYTHONUTF8': '1', 'PYTHONIOENCODING': 'utf-8', 'NO_COLOR': '1', **__import__('os').environ}
        try:
            completed = subprocess.run(
                [str(executable), 'parse', str(Path(path).resolve()), '--output', str(output.resolve()),
                 '--format', 'markdown', '--pages', '1'],
                cwd=str(base), env=env, capture_output=True, text=True,
                encoding='utf-8', errors='replace', timeout=timeout,
            )
        except subprocess.TimeoutExpired:
            return {'status': 'ocr-failed', 'page': 1, 'reason': 'OCR 超时'}
        except OSError as error:
            return {'status': 'ocr-failed', 'page': 1, 'reason': str(error)[:200]}
        if completed.returncode != 0:
            detail = (completed.stderr or completed.stdout or '').strip().splitlines()
            return {'status': 'ocr-failed', 'page': 1, 'reason': detail[-1][:200] if detail else ''}
        files = sorted(output.rglob('*.md'), key=lambda p: p.stat().st_size, reverse=True)
        if not files:
            return {'status': 'ocr-failed', 'page': 1, 'reason': 'OCR 未生成 Markdown'}
        lines = files[0].read_text('utf-8', errors='replace').splitlines()
        lines = [re.sub(r'^#+\s*', '', line) for line in lines]
        result = normalize_abstract_text(lines)
        if result['status'] != 'ok':
            # 无 Abstract 标记时取首段，但必须通过更严的 OCR 门槛。
            fallback = clean_text(first_section_body(lines))[:OCR_MAX_LENGTH].strip()
            if not meets_ocr_quality(fallback):
                return {'status': result['status'], 'page': 1}
            return {'status': 'ok', 'abstract': fallback, 'page': 1}
        if not meets_ocr_quality(result['abstract']):
            return {'status': 'too-short', 'page': 1}
        return {'status': 'ok', 'abstract': result['abstract'], 'page': 1}
    finally:
        if created:
            shutil.rmtree(base, ignore_errors=True)
        else:
            shutil.rmtree(output, ignore_errors=True)


def extract_abstract_with_fallback(path, mineru=None, workdir=None, max_pages=3):
    """先取文字层；只有无文字层时才走 OCR，其余状态原样返回。"""
    result = extract_abstract(path, max_pages=max_pages)
    # 扫描件常残留少量页眉字符（如 5 个），不能仅凭 no-text 判定；
    # 只要文字层没产出摘要，就交给 OCR 再试一次。
    if result['status'] == 'ok':
        return {**result, 'source': 'pdf'}
    ocr = extract_abstract_via_ocr(path, mineru, workdir=workdir)
    if ocr['status'] == 'ok':
        return {**ocr, 'source': 'ocr'}
    # 两边都失败时保留文字层的结论，便于区分“无文字层”与“无摘要”。
    return {**result, 'source': '', 'ocrStatus': ocr['status']}


def main(argv):
    if len(argv) < 2:
        print('用法：python pdf_abstract.py <pdf路径> [--mineru <路径>] [--ocr-workdir <目录>]', file=sys.stderr)
        return 2
    path = argv[1]
    mineru = None
    workdir = None
    args = argv[2:]
    for index, value in enumerate(args):
        if value == '--mineru' and index + 1 < len(args):
            mineru = args[index + 1]
        elif value == '--ocr-workdir' and index + 1 < len(args):
            workdir = args[index + 1]
    print(json.dumps(extract_abstract_with_fallback(path, mineru=mineru, workdir=workdir), ensure_ascii=False))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
