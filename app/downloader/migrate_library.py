"""离线转换每库 SQLite。支持盘点、备份、转换及恢复中断清理。"""
import argparse
from contextlib import closing, ExitStack
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import sys

# 便携 Python 使用 _pth 隔离，需显式加入迁移脚本所在目录。
sys.path.insert(0, str(Path(__file__).resolve().parent))
from categories import library_lock
from common import atomic_text, lock, sha256
import library_db as database
import library_records as records

TRANSLATION = ('batches', 'jobs', 'members', 'diagnostics')
FIXED = {'data/translation-history.sqlite': 'translation', 'data/jobs.json': 'jobs', 'data/uploads.json': 'uploads',
         'data/reading.json': 'reading', 'catalog/文献索引.json': 'catalog', 'catalog/待核实项.json': 'issues'}


def sources(root):
    meta = root / '.zhiyue'
    paths = {meta / rel: kind for rel, kind in FIXED.items() if os.path.lexists(meta / rel)}
    paths.update({p: 'batch' for p in (meta / 'batches').glob('*/下载状态.json')})
    for path in paths:
        if path.resolve(strict=True) != path or not path.is_file():
            raise ValueError(f'迁移源路径无效 {path}')
    return paths


def sql_rows(db, name):
    return db.execute(f'SELECT * FROM {name} ORDER BY rowid').fetchall()


def sqlite_inventory(path):
    with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)) as db:
        db.execute('BEGIN')
        database.check(db)
        names = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if names != set(TRANSLATION):
            raise ValueError(f'未知翻译历史结构 {path} {names}')
        content = {name: sql_rows(db, name) for name in TRANSLATION}
        digest = hashlib.sha256(records.encode(content).encode()).hexdigest()
        keys = {name: [list(r[:2]) if name == 'members' else r[0] for r in rows] for name, rows in content.items()}
        return {'hash': digest, 'keys': keys, 'counts': {name: len(rows) for name, rows in content.items()}}


def value(path, kind):
    raw = json.loads(path.read_text('utf-8-sig'))
    if kind == 'jobs' and isinstance(raw, dict):
        return raw['jobs']
    if kind == 'uploads':
        return raw['files']
    return raw


def describe(path, kind):
    if kind == 'translation':
        return sqlite_inventory(path)
    data = value(path, kind)
    if kind in ('jobs', 'uploads'):
        keys = [records.identifier(row, 'id') for row in data]
    elif kind == 'catalog':
        keys = [records.identifier(row, 'literature_id') for row in data['records']]
    elif kind == 'batch':
        keys = [records.identifier(row, 'item_id') for row in data['entries']]
    elif kind == 'reading':
        keys = list(data)
    else:
        keys = list(range(len(data['issues'])))
    if len(keys) != len(set(keys)):
        raise ValueError(f'迁移源含重复编号 {path}')
    return {'hash': sha256(path), 'count': len(keys), 'keys': keys}


def inventory(root):
    result = {}
    for path, kind in sources(root).items():
        try:
            result[path.relative_to(root).as_posix()] = dict(kind=kind, **describe(path, kind))
        except (ValueError, TypeError, KeyError, sqlite3.Error) as exc:
            raise ValueError(f'无法盘点 {path}: {exc}') from exc
    return result


def evidence(root, manifest):
    data = root / '.zhiyue/data'
    notes = []
    catalog = root / '.zhiyue/catalog/文献索引.json'
    paper_ids = set(manifest.get('.zhiyue/catalog/文献索引.json', {}).get('keys', []))
    batch_ids = {Path(name).parent.name for name, row in manifest.items() if row['kind'] == 'batch'}
    if (data / 'uploads.json').is_file():
        for row in value(data / 'uploads.json', 'uploads'):
            item = records.upload_record(row, root)
            if not (root / item['path']).is_file():
                notes.append({'upload': item['id'], 'missing': item['path']})
    chats = {}
    for path in (data / 'pi/chats').glob('*.json'):
        conversation = json.loads(path.read_text('utf-8-sig'))
        chat = conversation.get('chat', {})
        chats[chat.get('id')] = chat
    if (data / 'jobs.json').is_file():
        for job in value(data / 'jobs.json', 'jobs'):
            if job.get('batch') and job['batch'] not in batch_ids:
                notes.append({'job': job['id'], 'missingBatch': job['batch']})
            link = job.get('classification')
            if link and link['chatId'] not in chats:
                notes.append({'job': job['id'], 'missingChat': link['chatId']})
    if catalog.is_file():
        for record in value(catalog, 'catalog')['records']:
            for v in [record, *record.get('versions', [])]:
                for field in ('file', 'source_record'):
                    if v.get(field) and not (root / v[field]).is_file():
                        notes.append({'paper': record['literature_id'], 'missing': v[field]})
    history = data / 'translation-history.sqlite'
    if history.is_file():
        with closing(sqlite3.connect(history.as_uri() + '?mode=ro', uri=True)) as db:
            for job, paper in db.execute('SELECT id,paperId FROM jobs'):
                if paper not in paper_ids:
                    notes.append({'translation': job, 'missingPaper': paper})
            for name, message in db.execute('SELECT path,message FROM diagnostics'):
                notes.append({'translationSource': name, 'message': message,
                              'pdfExists': (data / 'translations' / name / 'zh.pdf').is_file()})
    historical = [p.relative_to(root).as_posix() for p in (root / 'papers').rglob('*下载状态.json')]
    return {'diagnostics': notes, 'historicalLedgers': historical}


def ensure_idle_sources(root):
    meta = root / '.zhiyue'
    for path in (meta / 'tmp').glob('*/archive_backups/*_归档事务.json'):
        if json.loads(path.read_text('utf-8-sig')).get('state') == 'prepared':
            raise ValueError(f'请先用原运行时执行 repair：{path}')
    for directory in (meta / 'data/repairs/rename', meta / 'tmp/paper_moves'):
        if any(directory.glob('*.json')):
            raise ValueError(f'请先核对原运行时的待修复记录：{directory}')
    jobs = meta / 'data/jobs.json'
    if jobs.is_file() and any(j['status'] in ('queued', 'running') for j in value(jobs, 'jobs')):
        raise ValueError('下载或归类任务正在执行，请等待任务结束后转换')
    history = meta / 'data/translation-history.sqlite'
    if history.is_file():
        with closing(sqlite3.connect(history.as_uri() + '?mode=ro', uri=True)) as db:
            outstanding = db.execute("SELECT count(*) FROM jobs WHERE status IN ('queued','running','saving','cancelling')").fetchone()[0]
            if outstanding:
                raise ValueError(f'仍有 {outstanding} 个翻译任务待处理，请等待任务结束后转换')


def backup(root, dest):
    if dest.is_relative_to(root) or dest.exists():
        raise ValueError('请使用文献库外的新备份目录')
    manifest = inventory(root)
    dest.mkdir(parents=True)
    for relative, item in manifest.items():
        source, target = root / relative, dest / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        if item['kind'] == 'translation':
            with closing(sqlite3.connect(source.as_uri() + '?mode=ro', uri=True)) as src:
                with closing(sqlite3.connect(target)) as out:
                    src.backup(out)
        else:
            shutil.copy2(source, target)
        if describe(target, item['kind'])['hash'] != item['hash']:
            raise ValueError(f'备份期间来源变化 {relative}')
    manifest_path = dest / 'manifest.json'
    program = Path(__file__).resolve().parents[1] / 'web/package.json'
    version = json.loads(program.read_text('utf-8'))['version'] if program.is_file() else '见配套运行时备份'
    atomic_text(manifest_path, json.dumps({'version': database.VERSION, 'programVersion': version,
                                          'root': str(root), 'sources': manifest, **evidence(root, manifest)},
                                          ensure_ascii=False, indent=2))
    atomic_text(dest / '恢复说明.md', '# 离线恢复\n\n退出桌面和 CLI，另存当前库。恢复迁移前配套运行时。'
                '将备份中的 `.zhiyue` 按原相对路径复制回原库，并将转换生成的 library.sqlite 及其日志移出库。'
                '按 manifest.json 核对所有来源后启动。恢复到备份时间点会失去此后的数据库更新。\n')
    return manifest


def match(actual, expected, label):
    if actual != expected:
        raise ValueError(f'转换后逐项核对失败 {label}')


def transfer(db, path, kind, original_root):
    if kind == 'translation':
        with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)) as src:
            for name in TRANSLATION:
                target = 'translation_' + name
                fields = [r[1] for r in src.execute(f'PRAGMA table_info({name})')]
                match(fields, [r[1] for r in db.execute(f'PRAGMA table_info({target})')], name)
                rows = sql_rows(src, name)
                db.executemany(f'INSERT INTO {target} VALUES ({",".join("?" for _ in fields)})', rows)
                match([tuple(r) for r in sql_rows(db, target)], rows, name)
        return
    data = value(path, kind)
    if kind == 'jobs':
        for row in data:
            records.job_save(db, row)
        match(records.jobs_read(db), data, path)
    elif kind == 'uploads':
        rows = [records.upload_record(row, original_root) for row in data]
        for row in rows:
            records.upload_add(db, row)
        match(records.uploads_read(db), rows, path)
    elif kind == 'reading':
        for key, fields in data.items():
            records.state_patch(db, key, fields)
        match(records.state_read(db), {k: {'readStatus': 'unread', 'starred': False, **v} for k, v in data.items()}, path)
    elif kind == 'catalog':
        records.catalog_save(db, data)
        readme = original_root / 'README.md'
        if readme.exists() and path.stat().st_mtime_ns >= readme.stat().st_mtime_ns:
            db.execute('INSERT INTO catalog_source VALUES (1,?)', (readme.stat().st_mtime_ns,))
        match(records.catalog_read(db), data, path)
    elif kind == 'batch':
        match(data['batch_id'], path.parent.name, path)
        records.batch_save(db, data)
        match(records.batch_read(db, data['batch_id']), data, path)
    else:
        catalog = records.catalog_read(db)
        if catalog is None:
            raise ValueError(f'缺少书目索引 {path}')
        match(catalog['issues'], data['issues'], path)


def convert(root, dest, rehearsal=False):
    manifest = json.loads((dest / 'manifest.json').read_text('utf-8'))
    original_root = Path(manifest['root'])
    if rehearsal == (root == original_root):
        raise ValueError('演练需使用隔离目录，正式迁移需匹配原库')
    source_map = manifest['sources']
    allowed = {'.zhiyue/' + key: kind for key, kind in FIXED.items()}
    for relative, item in source_map.items():
        parts = Path(relative).parts
        valid_batch = len(parts) == 4 and parts[:2] == ('.zhiyue', 'batches') and parts[-1] == '下载状态.json'
        if not (allowed.get(relative) == item['kind'] or valid_batch and item['kind'] == 'batch'):
            raise ValueError(f'清单来源无效 {relative}')
        source = dest / relative
        if source.resolve(strict=True) != source or describe(source, item['kind'])['hash'] != item['hash']:
            raise ValueError(f'备份校验失败 {relative}')
    if rehearsal:
        root.mkdir(parents=True, exist_ok=True)
    with ExitStack() as locks:
        if not rehearsal:
            for path in sorted((root / '.zhiyue/batches').glob('.*.lock')):
                locks.enter_context(lock(path, timeout=0))
        locks.enter_context(library_lock(root))
        if not rehearsal:
            ensure_idle_sources(root)
        existing = inventory(root)
        for rel, item in existing.items():
            match(item, source_map.get(rel), rel)
        with database.transaction(root, locked=True, migrating=True) as db:
            markers = dict(db.execute('SELECT path,sha256 FROM migration_sources'))
            for relative, item in source_map.items():
                if relative in markers:
                    match(markers[relative], item['hash'], relative)
                    continue
                if not rehearsal and relative not in existing:
                    raise ValueError(f'来源已移走 {relative}')
                try:
                    transfer(db, dest / relative, item['kind'], original_root)
                except (ValueError, KeyError, TypeError, sqlite3.Error) as exc:
                    raise ValueError(f'{relative}: {exc}') from exc
                db.execute('INSERT INTO migration_sources VALUES (?,?,?)', (relative, item['hash'], str(dest)))
            database.check(db)
        if not rehearsal:
            for relative in existing:
                path = root / relative
                match(describe(path, source_map[relative]['kind'])['hash'], source_map[relative]['hash'], relative)
                path.unlink()
    return {rel: row.get('counts', row.get('count')) for rel, row in source_map.items()}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('inventory', 'backup', 'rehearse', 'convert', 'verify'))
    parser.add_argument('--root', type=Path, required=True)
    parser.add_argument('--backup', type=Path)
    args = parser.parse_args()
    root = args.root.resolve()
    if args.action == 'inventory':
        return inventory(root)
    if args.action == 'verify':
        with database.reader(root) as db:
            database.check(db)
            return {'version': database.VERSION, 'integrity_check': 'ok', 'foreign_key_check': []}
    if not args.backup:
        parser.error('需要 --backup')
    dest = args.backup.resolve()
    if args.action == 'backup':
        with library_lock(root):
            return backup(root, dest)
    return convert(root, dest, args.action == 'rehearse')


if __name__ == '__main__':
    print(json.dumps(main(), ensure_ascii=False))
