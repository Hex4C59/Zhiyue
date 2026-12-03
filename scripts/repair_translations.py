"""按已备份的四个旧翻译 PDF 逐页迁移。发布和在线复核用法见 --help。"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
from contextlib import closing
from dataclasses import dataclass
from pathlib import Path

import pypdfium2 as pdfium
from PIL import Image

REPO = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(REPO / 'app/downloader'), str(REPO / 'app/workbench/python'), str(REPO)]
from common import lock, now, save, sha256
from storage import database
from storage.locking import library_lock
import translation_history as history

BASE = Path('.zhiyue/data/translations')
BASELINE = REPO / '.tmpwork/repair-nine/baseline.json'
DPI = 144
TARGETS = (
    ('L003', '62bb72b34356eb4b4b3fef19054cb0da85f3d9ff5d1072a6f5835f18b923d67c'),
    ('L003', '9f58752c4b4b89c8f6d371fd8d18443368a57ecae78629a297e3f1b0d556ca7b'),
    ('L025', '76d3ea8d163a0b3277efb11575baf59e354f889de3751e422f983083f2be5ff4'),
    ('L025', 'e270a4382f2d13d6976be5e5415c36aa83885e40c93546929194fc0c49c36a6f'),
)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def tree_hashes(directory):
    """只读取普通文件和目录。包括空目录名，避免移动时把未识别的资料一起带走。"""
    result = {}

    def visit(folder):
        for path in sorted(history.ordinary(folder, True).iterdir()):
            name = path.relative_to(directory).as_posix()
            if path.is_dir():
                result[name + '/'] = None
                visit(path)
            else:
                result[name] = sha256(history.ordinary(path))

    visit(directory)
    return result


def mkdir(path):
    require(path.resolve() == path, f'工作路径包含链接或重定向 {path}')
    path.mkdir(parents=True, exist_ok=True)
    return history.ordinary(path, True)


@dataclass(frozen=True)
class Version:
    root: Path
    work: Path
    paper: str
    key: str
    source: str
    legacy: dict
    old_hashes: dict

    @property
    def relative(self):
        return BASE / self.paper / self.key

    @property
    def original(self):
        return self.work / 'original' / self.relative

    @property
    def final(self):
        return self.root / self.relative

    @property
    def backup(self):
        return self.work / 'translation-backups' / self.paper / self.key

    @property
    def stage(self):
        return self.work / 'translation-staging' / self.paper / self.key


def primary(db, paper):
    row = db.execute('SELECT file FROM catalog_papers WHERE id=?', (paper,)).fetchone()
    require(row and isinstance(row[0], str), f'{paper} 缺少主文件')
    path = Path(row[0])
    require(not path.drive and path.parts[:1] == ('papers',) and '..' not in path.parts, f'{paper} 主文件路径无效')
    return path.as_posix()


def check_source(db, version):
    require(primary(db, version.paper) == version.source, f'{version.paper} 主文件路径已变化')
    source = history.ordinary(version.root / version.source)
    require(sha256(source) == version.legacy['sourceHash'], f'{version.paper} 主文件内容已变化')


def load_versions(baseline):
    baseline = baseline.resolve(strict=True)
    work = baseline.parent
    data = json.loads(baseline.read_bytes())
    root = Path(data['root']).resolve(strict=True)
    require(not work.is_relative_to(root), '备份和工作目录须位于文献库以外')
    rows = {(row['paperId'], row['key']): row for row in data['translations']}
    require(len(data['translations']) == len(TARGETS) and rows.keys() == set(TARGETS), '基线与四个指定版本不符')
    versions = []
    with database.reader(root) as db:
        for paper, key in TARGETS:
            row = rows[paper, key]
            source = primary(db, paper)
            relative = BASE / paper / key
            hashes = {name: data['files'][(relative / name).as_posix()] for name in ('result.json', 'zh.pdf')}
            original = work / 'original' / relative
            require(tree_hashes(original) == hashes and hashes['zh.pdf'] == row['pdfHash'], f'{paper}/{key} 备份不符')
            legacy = json.loads((original / 'result.json').read_bytes())
            require(legacy == {k: v for k, v in row.items() if k not in ('paperId', 'pdfHash')}, '旧译本说明与基线不符')
            pages, review = legacy['pages'], legacy['reviewPages']
            require(type(pages) is int and pages > 0 and isinstance(review, list) and
                    all(type(p) is int and 1 <= p <= pages for p in review), '旧译本页序无效')
            require(sha256(history.ordinary(work / 'original' / source)) == data['files'][source] == row['sourceHash'],
                    f'{paper} 主 PDF 备份不符')
            version = Version(root, work, paper, key, source, legacy, hashes)
            check_source(db, version)
            versions.append(version)
    return versions


def state(version):
    """两次同卷改名之间只有备份可见，备份完整才可续发。未知同键成品交给后续校验，绝不覆盖。"""
    history.ordinary(version.final.parent, True)
    if os.path.lexists(version.backup):
        require(tree_hashes(version.backup) == version.old_hashes, f'{version.key} 移出的旧版与基线不符')
        return 'published' if os.path.lexists(version.final) else 'archived'
    require(tree_hashes(version.final) == version.old_hashes, f'{version.key} 当前旧版与基线不符')
    return 'legacy'


def section(number, name, text, review):
    parts = [f'## 第 {number} 页']
    if review:
        parts.append('> 旧译本标记此页需复核。')
    parts.append(f'![第 {number} 页全页图](images/{name})')
    if text:
        # 原有的公式、链接和换行都按可复制文字显示，避免被当作 Markdown 指令。
        longest = max((len(match) for match in re.findall(r'`+', text)), default=0)
        fence = '`' * max(3, longest + 1)
        parts.append(f'{fence}text\n{text}\n{fence}')
    return '\n\n'.join(parts)


def page_record(page, path, number, review, writing):
    with closing(page.get_textpage()) as textpage:
        text = textpage.get_text_bounded().replace('\r\n', '\n').replace('\r', '\n').strip('\n')
    with closing(page.render(scale=DPI / 72, draw_annots=True, rev_byteorder=True)) as bitmap, bitmap.to_pil() as image:
        pixels = digest(image.tobytes())
        if writing and not os.path.lexists(path):
            # 中断最多留下本页的临时文件。恢复时已落盘的页须与 PDF 重渲染的全页 RGB 像素相同。
            tmp = path.with_suffix('.part')
            if os.path.lexists(tmp):
                history.ordinary(tmp).unlink()
            image.save(tmp, format='PNG')
            tmp.rename(path)
        with Image.open(history.ordinary(path)) as stored:
            require(stored.format == 'PNG' and stored.mode == image.mode == 'RGB' and stored.size == image.size
                    and digest(stored.tobytes()) == pixels, f'{path} 全页像素不符')
        evidence = dict(page=number, file=path.name, sizePx=list(image.size), pixelsSha256=pixels,
                        pngSha256=sha256(path), textChars=len(text), textSha256=digest(text.encode()), review=review)
    return section(number, path.name, text, review), evidence


def prepare(version, directory, *, writing):
    images = mkdir(directory / 'images') if writing else history.ordinary(directory / 'images', True)
    blocks, pages = [], []
    pdf = history.ordinary(version.original / 'zh.pdf').read_bytes()
    require(digest(pdf) == version.old_hashes['zh.pdf'], '渲染输入与翻译 PDF 基线不符')
    with pdfium.PdfDocument(pdf) as doc:
        doc.init_forms()
        count = len(doc)
        require(count == version.legacy['pages'], '翻译 PDF 实际页数与旧版说明不符')
        for number in range(1, count + 1):
            name = f'page-{number:03}.png'
            with closing(doc[number - 1]) as page:
                review = number in version.legacy['reviewPages']
                block, record = page_record(page, images / name, number, review, writing)
            blocks.append(block)
            pages.append(record)
    result = {**version.legacy, 'sections': count, 'images': count}
    content = {'zh.md': '\n\n'.join(blocks) + '\n',
               'result.json': json.dumps(result, ensure_ascii=False, indent=2) + '\n'}
    expected = {'images/': None, **{'images/' + page['file']: page['pngSha256'] for page in pages}}
    for name, text in content.items():
        path = directory / name
        if writing:
            if os.path.lexists(path):
                history.ordinary(path)
            path.write_bytes(text.encode())
        expected[name] = digest(text.encode())
    require(tree_hashes(directory) == expected, f'{version.key} 译本正文、说明或文件清单不符')
    # 在线扫描的字段和时间校验须在移动旧目录之前通过。
    history.read_product(directory)
    return expected, pages


def product_times(version):
    return {path: path.stat().st_mtime_ns for folder in (version.final, version.backup)
            for path in folder.rglob('*') if path.is_file()}


def repair_version(version):
    before = state(version)
    stamps = product_times(version) if before == 'published' else {}
    directory = version.final if before == 'published' else version.stage
    hashes, _ = prepare(version, directory, writing=before != 'published')
    mkdir(version.backup.parent)
    require(version.root.stat().st_dev == version.work.stat().st_dev, '原子发布要求文献库与备份在同一卷')
    with library_lock(version.root), database.transaction(version.root, locked=True) as db:
        check_source(db, version)
        current = state(version)
        require(current == before, f'{version.key} 准备期间发布状态发生变化')
        require(tree_hashes(directory) == hashes, f'{version.key} 准备期间成品发生变化')
        if current == 'legacy':
            version.final.rename(version.backup)
        if current != 'published':
            # 只有完整的目录才能进入服务扫描范围。若进程在此处中止，旧实物仍在 backup，准备好的页仍在 stage。
            version.stage.rename(version.final)
        changes = history.backfill_version(db, version.root, version.paper, version.key)
        changes['dbRowChanges'] = db.total_changes
    if stamps:
        require(stamps == product_times(version), '重复发布改变了成品或旧备份的时间戳')
        changes['stableFileTimestamps'] = len(stamps)
    return dict(paperId=version.paper, key=version.key, stateBefore=before, **changes)


def inventory(versions):
    root = versions[0].root
    others = {}
    with database.reader(root) as db:
        counts = dict(db.execute('SELECT status,count(*) FROM translation_jobs GROUP BY status'))
        has_omitted = db.execute("SELECT 1 FROM sqlite_master WHERE name='translation_omitted_results'").fetchone()
        omitted = set()
        if has_omitted:
            omitted.update(map(tuple, db.execute('SELECT paperId,key FROM translation_omitted_results')))
        for paper in sorted({v.paper for v in versions}):
            for directory in sorted((root / BASE / paper).iterdir()):
                key = directory.name
                if (paper, key) in TARGETS or not re.fullmatch(r'[0-9a-f]{64}', key):
                    continue
                result = history.read_product(directory)
                jobs = [dict(job) for job in db.execute('SELECT * FROM translation_jobs WHERE paperId=? AND key=? '
                                                        'ORDER BY id', (paper, key))]
                others[f'{paper}/{key}'] = dict(result=result, hashes=tree_hashes(directory), jobs=jobs,
                                               omitted=(paper, key) in omitted)
        interrupted = db.execute("SELECT count(*) FROM translation_jobs WHERE stage='上次翻译中断'").fetchone()[0]
    return dict(at=now(), root=str(root), others=others, jobCounts=counts, interrupted=interrupted)


def repair(baseline):
    work = baseline.resolve(strict=True).parent
    with lock(work / 'translation-repair.lock'):
        versions = load_versions(baseline)
        receipt = work / 'translation-publication.json'
        identity = sha256(baseline)
        if receipt.exists():
            journal = json.loads(history.ordinary(receipt).read_bytes())
            require(journal['baselineSha256'] == identity, '发布记录与基线不符')
        else:
            journal = dict(baselineSha256=identity, before=inventory(versions), first={}, replay={})
            save(receipt, journal)
        rows = []
        for version in versions:
            row = repair_version(version)
            pair = f'{version.paper}/{version.key}'
            group = journal['replay'] if pair in journal['first'] else journal['first']
            if pair not in group:
                group[pair] = {k: v for k, v in row.items() if k not in ('paperId', 'key')}
                save(receipt, journal)
            rows.append(row)
        return rows


def main():
    parser = argparse.ArgumentParser(description='逐页迁移基线中的四个旧译本或核对正在运行的本机服务。')
    parser.add_argument('action', choices=('publish', 'verify'))
    parser.add_argument('--baseline', type=Path, default=BASELINE)
    parser.add_argument('--url', help='verify 使用的现有桌面服务地址，例如 http://127.0.0.1:51662')
    args = parser.parse_args()
    if args.action == 'publish':
        rows = repair(args.baseline)
        print(json.dumps([{k: row[k] for k in ('paperId', 'key', 'stateBefore', 'history', 'dbRowChanges')}
                          for row in rows], ensure_ascii=False, indent=2))
    else:
        if not args.url:
            parser.error('verify 需要现有服务的 --url')
        from scripts.verify_repaired_translations import verify
        print(verify(args.baseline, args.url))


if __name__ == '__main__':
    main()
