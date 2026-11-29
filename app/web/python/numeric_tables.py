"""用原 PDF 的表格裁图保留 MinerU 粘连的小数列和跨行标签。"""
import hashlib
import re
from collections import defaultdict

# 只检查有表头分隔符的连续 Markdown 管道行。
PIPE_TABLE = re.compile(r'^\|[^\n]+\|[ \t]*\n\|(?:[ \t]*:?-+:?[ \t]*\|)+[ \t]*(?:\n\|[^\n]+\|[ \t]*)+', re.M)
DECIMAL = re.compile(r'[+-]?\d+\.\d+')
GLUED = re.compile(r'\d+(?:\.\d{3,})+\.\d+')


def _signature(table):
    rows = [[cell.strip() for cell in row.strip().strip('|').split('|')] for row in table.splitlines()]
    if any(len(row) != len(rows[0]) for row in rows):
        return None
    columns = []
    for values in zip(*rows[2:]):
        if all(DECIMAL.fullmatch(v) or GLUED.fullmatch(v) for v in values) and any(GLUED.fullmatch(v) for v in values):
            columns.append(''.join(values))
    if len(columns) >= 2:
        return ''.join(''.join(rows[0]).split()), columns
    return None


def _candidates(page, header, columns):
    # 坐标为 PDF 点，自页顶向下。先匹配同宽横线之间的完整表头，再核对每列所有数字。
    rules = defaultdict(set)
    for edge in page.horizontal_edges:
        if edge['width'] >= 60:
            rules[round(edge['x0']), round(edge['x1'])].add(round(edge['top'], 1))
    for (left, right), positions in rules.items():
        levels = sorted(positions)
        if len(levels) < 3:
            continue
        left = max(page.bbox[0], left - 2)
        right = min(page.bbox[2], right + 2)
        for i, (top, body) in enumerate(zip(levels, levels[1:])):
            if not 5 <= body - top <= 60:
                continue
            heading = page.crop((left, top, right, body)).extract_text(x_tolerance=1)
            if ''.join(heading.split()) != header:
                continue
            for bottom in levels[i + 2:]:
                words = page.crop((left, body, right, bottom)).extract_words(x_tolerance=1)
                aligned = defaultdict(list)
                for word in sorted(words, key=lambda w: w['top']):
                    if DECIMAL.fullmatch(word['text']):
                        aligned[round(word['x1'])].append(word['text'])
                actual = [''.join(aligned[x]) for x in sorted(aligned)]
                if [value for value in actual if value in columns] == columns:
                    yield left, max(page.bbox[1], top - 1), right, min(page.bbox[3], bottom + 1)
                    break


def restore_numeric_tables(markdown, pdf_path, images_dir):
    pending = []
    for match in PIPE_TABLE.finditer(markdown):
        signature = _signature(match.group())
        if signature:
            pending.append((match, signature, []))
    if not pending:
        return markdown, 0

    import pdfplumber
    images = set()
    with pdfplumber.open(pdf_path) as pdf:
        for page_index, page in enumerate(pdf.pages):
            for _, (header, columns), hits in pending:
                hits.extend((page_index, box) for box in _candidates(page, header, columns))
            page.close()
        for match, _, hits in reversed(pending):
            if len(hits) == 1:
                page_index, box = hits[0]
                image = pdf.pages[page_index].crop(box).to_image(resolution=240).original
                name = f'table_{hashlib.sha256(image.tobytes()).hexdigest()[:16]}.png'
                image.save(images_dir / name)
                images.add(name)
                replacement = f'![原文表格（PDF 第 {page_index + 1} 页）](images/{name})'
            else:
                replacement = match.group() + '\n\n此表的数字可能发生粘连，请以原文 PDF 为准。'
            markdown = markdown[:match.start()] + replacement + markdown[match.end():]
    return markdown, len(images)
