"""核验 L867 的重复透明组。使用下载器 Python 运行本脚本，报告和副本写入 .tmpwork/repair-nine。"""
from __future__ import annotations

import hashlib
import io
import json
import logging
import os
import re
import shutil
import sqlite3
import subprocess
import tempfile
import xml.etree.ElementTree as ET
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from urllib.request import urlopen

import pypdf
from PIL import Image
from pypdf import PdfReader
from pypdf.generic import BooleanObject, DictionaryObject, IndirectObject, NameObject, read_object

ROOT = Path(__file__).resolve().parents[1]
WORK = ROOT / '.tmpwork/repair-nine'
BATCH, ITEM, PAPER = '20261201_web_e1ee420e', 'I0002', 'L867'
SOURCE_SHA = '6a78dea99bbe09927d61395db943af15b60028cba4e0dfd7df7c65ae5f0bc652'
FORMS = (575, 992, 1011)
PAGES, DPI = 18, 144
ACL = 'https://aclanthology.org/2026.findings-acl.440'
SPACE = re.compile(rb'(?:[\x00\t\n\f\r ]+|%[^\r\n]*)*')


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def save(path: Path, data: bytes) -> None:
    # 先在同一目录写完，再替换该目录项。重复核验时读取者只会看到完整文件。
    temp = tempfile.NamedTemporaryFile(dir=path.parent, delete=False)
    staged = Path(temp.name)
    try:
        with temp:
            temp.write(data)
        os.replace(staged, path)
    finally:
        staged.unlink(missing_ok=True)


def pypdf_pages(data: bytes, *, strict: bool) -> tuple[int, str]:
    output = io.StringIO()
    handler = logging.StreamHandler(output)
    logger = logging.getLogger('pypdf')
    logger.addHandler(handler)
    try:
        with PdfReader(io.BytesIO(data), strict=strict) as reader:
            for page in reader.pages:
                page.extract_text()  # 与台账的逐页提取走同一条延迟加载路径。
            return len(reader.pages), output.getvalue()
    finally:
        logger.removeHandler(handler)
        handler.close()


def group_dictionary(value) -> dict:
    group = value.get_object()  # 压缩对象流中的间接字典也由 pypdf 按 xref 解引用。
    if type(group) is not DictionaryObject or group.get('/S') is None:
        raise ValueError('透明组需要包含 /S 的字典')
    decoded = {}
    for key in group:
        entry = group[key]
        if key in ('/I', '/K') and isinstance(entry, BooleanObject):
            decoded[str(key)] = entry.value
        elif key in ('/Type', '/S', '/CS') and isinstance(entry, NameObject):
            decoded[str(key)] = str(entry)
        else:
            raise ValueError(f'超出本次可核验的透明组属性范围 {key}={entry!r}')
    if decoded.get('/Type', '/Group') != '/Group' or decoded['/S'] != '/Transparency':
        raise ValueError(f'透明组类型不符 {decoded!r}')
    return decoded


def inspect_form(data: bytes, reader: PdfReader, number: int) -> dict:
    # 从有效 xref 定位，只让 pypdf 逐项读取 Form 的外层字典。嵌套字典、字符串及流内容均不会被误改。
    stream = io.BytesIO(data)
    stream.seek(reader.xref[0][number])
    if reader.read_object_header(stream) != (number, 0) or stream.read(2) != b'<<':
        raise ValueError(f'Form {number} 的 xref 未指向相应字典')
    fields, groups = {}, {}
    while True:
        start = SPACE.match(data, stream.tell()).end()
        stream.seek(start)
        if data.startswith(b'>>', start):
            break
        key = read_object(stream, reader)
        if not isinstance(key, NameObject):
            raise ValueError(f'Form {number} 在 {start} 的字典键无效')
        stream.seek(SPACE.match(data, stream.tell()).end())
        value = read_object(stream, reader)
        if key != '/Group':
            if key in fields:
                raise ValueError(f'Form {number} 另有重复键 {key}')
            fields[key] = value
            continue
        kind = 'indirect' if isinstance(value, IndirectObject) else 'direct'
        if kind in groups:
            raise ValueError(f'Form {number} 有多个 {kind} 透明组')
        entry = {'span': [start, stream.tell()], 'dictionary': group_dictionary(value)}
        if kind == 'indirect':
            entry['reference'] = f'{value.idnum} {value.generation} R'
        groups[kind] = entry
    if (fields.get('/Type'), fields.get('/Subtype')) != ('/XObject', '/Form') or set(groups) != {'direct', 'indirect'}:
        raise ValueError(f'对象 {number} 需要是有一对直接和间接透明组的 Form XObject')
    # PDF 透明组的 I、K 默认 false，Type 可省略。缺省 CS 保留为未指定，以免把它推定为 DeviceRGB。
    defaults = {'/Type': '/Group', '/I': False, '/K': False, '/CS': None}
    direct = defaults | groups['direct']['dictionary']
    indirect = defaults | groups['indirect']['dictionary']
    differences = {k: {'direct': v, 'indirect': indirect[k]} for k, v in direct.items() if v != indirect[k]}
    return {'form': number, **groups, 'differences': differences, 'page_resource_references': []}


def inspect_forms(data: bytes, numbers: tuple[int, ...]) -> list[dict]:
    with PdfReader(io.BytesIO(data), strict=True) as reader:
        forms = {number: inspect_form(data, reader, number) for number in numbers}
        for index, page in enumerate(reader.pages, 1):
            xobjects = page['/Resources'].get('/XObject')
            if xobjects is None:
                continue
            for ref in xobjects.get_object().values():
                if isinstance(ref, IndirectObject) and ref.generation == 0 and ref.idnum in forms:
                    forms[ref.idnum]['page_resource_references'].append(index)
    return list(forms.values())


def normalize(data: bytes, forms: list[dict], *, remove: str) -> bytes:
    copy = bytearray(data)
    for form in forms:
        start, end = form[remove]['span']  # 从键首到值末，半开字节区间。
        copy[start:end] = b' ' * (end - start)
    return bytes(copy)


def page_record(number: int, size_pt, rotation, text: bytes, image: Image.Image) -> dict:
    with image.convert('RGB') as rgb:
        return {'page': number, 'size_pt': list(size_pt), 'rotation': rotation, 'size_px': list(rgb.size),
                'text_bytes': len(text), 'text_sha256': digest(text), 'pixels_sha256': digest(rgb.tobytes())}


def pdfium_pages(path: Path) -> tuple[str, list[dict]]:
    import pypdfium2 as pdfium

    records = []
    with pdfium.PdfDocument(path) as document:
        for index in range(len(document)):
            with closing(document[index]) as page, closing(page.get_textpage()) as textpage:
                text = textpage.get_text_bounded(errors='strict').encode('utf-8')
                with closing(page.render(scale=DPI / 72, draw_annots=True)) as bitmap, bitmap.to_pil() as image:
                    records.append(page_record(index + 1, page.get_size(), page.get_rotation(), text, image))
    return f'{pdfium.PDFIUM_INFO} (pypdfium2 {pdfium.PYPDFIUM_INFO})', records


def poppler_pages(path: Path) -> tuple[str, list[dict]]:
    bundled = ROOT / 'tools/poppler/Library/bin/pdftoppm.exe'
    ppm = bundled if bundled.is_file() else Path(shutil.which('pdftoppm') or 'pdftoppm')

    def run(name, *args, version=False):
        binary = ppm.with_name(name + ppm.suffix)
        proc = subprocess.run([binary, *args], capture_output=True, timeout=90, env={**os.environ, 'LC_ALL': 'C'})
        if proc.returncode:
            raise RuntimeError(f'{name} 退出码 {proc.returncode} {proc.stderr.decode("utf-8", "replace")}')
        return proc.stderr + proc.stdout if version else proc.stdout

    version = run('pdfinfo', '-v', version=True).decode().splitlines()[0]
    info = run('pdfinfo', '-f', '1', '-l', '2147483647', path)
    count_match = re.search(rb'^Pages:\s*(\d+)\s*$', info, re.M)
    if not count_match:
        raise ValueError('pdfinfo 缺少页数')
    count = int(count_match[1])
    sizes = {int(i): (float(w), float(h)) for i, w, h in
             re.findall(rb'^Page\s+(\d+) size:\s*([\d.]+) x ([\d.]+) pts', info, re.M)}
    rotations = {int(i): int(r) for i, r in re.findall(rb'^Page\s+(\d+) rot:\s*(\d+)', info, re.M)}
    text = run('pdftotext', '-enc', 'UTF-8', '-eol', 'unix', path, '-').split(b'\f')
    if len(text) != count + 1 or text[-1] != b'':
        raise ValueError('pdftotext 分页符与 pdfinfo 页数不符')
    records = []
    for page in range(1, count + 1):
        ppm_bytes = run('pdftoppm', '-f', str(page), '-l', str(page), '-r', str(DPI), '-singlefile', path)
        with Image.open(io.BytesIO(ppm_bytes)) as image:
            records.append(page_record(page, sizes[page], rotations[page], text[page - 1], image))
    return version, records


def compare_pages(original: list[dict], candidate: list[dict], expected_pages: int) -> dict:
    fields = ('size_pt', 'rotation', 'size_px', 'text_sha256', 'pixels_sha256')
    differences = {key: [i for i, (a, b) in enumerate(zip(original, candidate), 1) if a[key] != b[key]]
                   for key in fields}
    counts_match = len(original) == len(candidate) == expected_pages
    return {'page_counts': [len(original), len(candidate)], 'differences': differences,
            'match': counts_match and not any(differences.values())}


def verify_pdf(source: Path, work: Path, validation: dict, numbers: tuple[int, ...]) -> dict:
    data = source.read_bytes()
    issues = []
    evidence = {'pypdf_version': pypdf.__version__, 'dpi': DPI, 'pixel_format': 'RGB8', 'source_bytes': len(data),
                'reasons': issues}
    report = {'verified': False, 'status': 'pending', 'sha256': digest(data), 'warning': validation['parser_warnings'],
              'pages': 0, 'evidence': evidence}
    try:
        report['pages'], observed = pypdf_pages(data, strict=False)
        evidence['observed_parser_warnings'] = observed
        if report['sha256'] != validation['sha256'] or report['pages'] != validation['pages']:
            issues.append('原件散列或页数与目标不符')
            return report
        forms = evidence['forms'] = inspect_forms(data, numbers)
        expected = []
        for form in forms:
            end = max(form[k]['span'][1] for k in ('direct', 'indirect'))
            expected.append(f'Multiple definitions in dictionary at byte {hex(end)} for key /Group')
            if form['differences']:
                issues.append(f"Form {form['form']} 的透明组语义不同")
        if observed != report['warning'] or sorted(observed.splitlines()) != sorted(expected):
            issues.append('现场完整警告、台账警告和重复键位置未全部对应')
        documents = {'original': source}
        copies = evidence['copies'] = {}
        for keep, remove in [('direct', 'indirect'), ('indirect', 'direct')]:
            label = f'keep_{keep}'
            path = work / f'L867-keep-{keep}.pdf'
            candidate = normalize(data, forms, remove=remove)
            save(path, candidate)
            count, warnings = pypdf_pages(candidate, strict=True)
            copies[label] = {'file': path.name, 'sha256': digest(candidate), 'bytes': len(candidate),
                             'pages': count, 'parser_warnings': warnings}
            if count != report['pages'] or warnings:
                issues.append(f'{label} 严格解析出现页数差异或警告')
            documents[label] = path
    except Exception as exc:
        issues.append(f'透明组核验未完成 {type(exc).__name__} {exc}')
        return report

    engines = evidence['renderers'] = {}
    for name, render in [('PDFium', pdfium_pages), ('Poppler', poppler_pages)]:
        result = engines[name] = {'documents': {}, 'comparisons': {}}
        try:
            for label, path in documents.items():
                version, pages = render(path)
                result['version'] = version
                result['documents'][label] = pages  # 列表按 PDF 页序，首项为第 1 页。
                if label != 'original':
                    comp = compare_pages(result['documents']['original'], pages, report['pages'])
                    result['comparisons'][label] = comp
                    if not comp['match']:
                        issues.append(f'{name} 与 {label} 的逐页比较存在差异')
        except Exception as exc:
            issues.append(f'{name} 核验未完成 {type(exc).__name__} {exc}')
    evidence['source_sha256_after'] = digest(source.read_bytes())
    if evidence['source_sha256_after'] != report['sha256']:
        issues.append('核验结束时原件散列发生变化')
    report['verified'] = not issues
    report['status'] = 'verified' if report['verified'] else 'pending'
    return report


def check_acl(work: Path, source: Path) -> dict:
    # 从发布页面的站点构建提交回查 ACL 元数据的 revision/erratum，并单独取当前官方 PDF 的实际字节。
    result = {'checked_at': datetime.now(timezone.utc).isoformat(), 'landing_url': ACL + '/', 'pdf_url': ACL + '.pdf'}
    try:
        with urlopen(result['landing_url'], timeout=30) as response:
            html = response.read()
        save(work / 'acl-landing.html', html)
        with urlopen(result['pdf_url'], timeout=30) as response:
            pdf = response.read()
            result.update(pdf_http_status=response.status, pdf_last_modified=response.headers.get('Last-Modified'))
        if not pdf.startswith(b'%PDF-'):
            raise ValueError('ACL 正文响应缺少 PDF 文件头')
        save(work / 'acl-current.pdf', pdf)
        result.update(pdf_sha256=digest(pdf), pdf_bytes=len(pdf), same_as_original=pdf == source.read_bytes())
        commit = re.search(rb'github\.com/acl-org/acl-anthology/tree/([0-9a-f]{40})', html)
        if not commit:
            raise ValueError('ACL 页面未给出站点构建提交')
        revision = commit[1].decode('ascii')
        url = f'https://raw.githubusercontent.com/acl-org/acl-anthology/{revision}/data/xml/2026.findings.xml'
        result['metadata_url'] = url
        with urlopen(url, timeout=30) as response:
            paper = ET.parse(response).find("volume[@id='acl']/paper[@id='440']")
        if paper is None or paper.findtext('doi') != '10.18653/v1/2026.findings-acl.440':
            raise ValueError('ACL 元数据中的论文标识不符')
        save(work / 'acl-entry.xml', ET.tostring(paper, encoding='utf-8'))
        change_types = {'revision', 'errata', 'erratum', 'correction', 'corrigendum'}
        result['revisions_or_errata'] = [ET.tostring(node, encoding='unicode') for node in paper.iter()
                                         if node.tag in change_types or node.get('type') in change_types]
        result['attachments'] = [{'type': a.get('type'), 'file': a.text} for a in paper.findall('attachment')]
        if result['same_as_original'] and not result['revisions_or_errata']:
            result['finding'] = 'ACL 当前正文与原件逐字节相同，该论文元数据中未列修订或勘误。'
        else:
            result['finding'] = 'ACL 正文或修订记录存在变化，需要核对出版方提供的版本。'
    except Exception as exc:
        result['error'] = f'{type(exc).__name__} {exc}'
    return result


def main() -> int:
    WORK.mkdir(parents=True, exist_ok=True)
    library = ROOT / 'library'
    db_path = library / '.zhiyue/data/library.sqlite'
    report = {'verified': False, 'status': 'pending', 'sha256': '', 'warning': '', 'pages': 0,
              'evidence': {'reasons': []}}
    try:
        with closing(sqlite3.connect(db_path.as_uri() + '?mode=ro', uri=True)) as db:
            row = db.execute('SELECT file, details FROM download_items WHERE batch_id=? AND id=? AND paper_id=?',
                             (BATCH, ITEM, PAPER)).fetchone()
        if row is None:
            raise ValueError('批次台账缺少指定文献')
        validation = json.loads(row[1])['validation']
        report['warning'] = validation['parser_warnings']
        source = (library / row[0]).resolve(strict=True)
        if not source.is_relative_to(library / 'papers') or source.suffix.lower() != '.pdf':
            raise ValueError('台账路径应指向 papers/ 中的归档 PDF')
        if (validation['sha256'], validation['pages']) != (SOURCE_SHA, PAGES):
            raise ValueError('台账中的源散列或页数与指定 L867 出版文件不符')
        report = verify_pdf(source, WORK, validation, FORMS)
        evidence = report['evidence']
        evidence.update(paper_id=PAPER, batch_id=BATCH, item_id=ITEM, source=row[0])
        if any(form['differences'] for form in evidence.get('forms', [])):
            evidence['acl'] = check_acl(WORK, source)
    except Exception as exc:
        report.update(verified=False, status='pending')
        report['evidence']['reasons'].append(f'{type(exc).__name__} {exc}')
    output = WORK / 'pdf-verification.json'
    save(output, (json.dumps(report, ensure_ascii=False, indent=2) + '\n').encode('utf-8'))
    print(f"{report['status']} {report['pages']} 页 {output}")
    return 0 if report['verified'] else 1


if __name__ == '__main__':
    raise SystemExit(main())
