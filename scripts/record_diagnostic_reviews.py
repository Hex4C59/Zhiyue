"""从修复基线和安装版的续跑、受理、全页核验记录关联原诊断，可重复执行。"""
import argparse
import json
import os
from pathlib import Path
import sys
import tempfile

REPO = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(REPO / 'app/downloader'), str(REPO / 'app/workbench/python')]
from acquisition import batches
from common import load, lock, sha256
from storage import database
from storage.locking import library_lock
import diagnostic_reviews as reviews
from diagnostics_store import task_entries


def publish(root, batch, source, dest, originals, db):
    # 在批次锁内按故障指纹逐项绑定。一份续跑可复核同一批次对同一条目的两次失败。
    entries = {entry['id']: entry for entry in task_entries(db)}
    content = source.read_bytes()
    target = root / '.zhiyue/batches' / batch / dest
    target.parent.mkdir(parents=True, exist_ok=True)
    if not target.exists():
        with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as staged:
            staged.write(content)
        try:
            os.replace(staged.name, target)
        finally:
            Path(staged.name).unlink(missing_ok=True)
    if target.read_bytes() != content:
        raise ValueError('已有不同版本的证据文件，请核对批次 ' + batch)
    proof = json.loads(content)
    checked = proof.get('completedAt') or proof.get('at') or proof['evidence']['acl']['checked_at']
    for key, original_digest in originals.items():
        reviews.register(root, db, entries[key], original_digest, checked, f'{batch}/{dest}', sha256(target))


def run(work):
    base = load(work / 'baseline.json')
    root = Path(base['root']).resolve()
    backup = work / 'original'
    if sha256(database.database_path(backup)) != base['files']['.zhiyue/data/library.sqlite']:
        raise ValueError('数据库备份摘要不匹配')
    with database.reader(backup) as db:
        original = {e['id']: reviews.fault_fingerprint(db, e) for e in task_entries(db)}
    for batch in ('20261201_web_f08861af', '20261201_web_bcda507d', '20261201_web_e1ee420e'):
        exports = []
        for kind in ('download', 'ieee'):
            jobs = {f"job:{j['id']}": original[f"job:{j['id']}"] for j in base['failures'] if j['batch'] == batch and
                    any(s.get('action') == kind and s.get('status') == 'failed' for s in j['steps'])}
            if not jobs:
                continue
            if kind == 'download':
                exports.append((work / f'{batch}-resume.json', '复验/download.json', jobs))
            else:
                _, state = batches.read(root, batch)
                receipts = [e['brokerId'] for e in state['events'] if e.get('event') == 'ieee_submitted' and e.get('brokerId')]
                if len(receipts) != 1:
                    raise ValueError('请核对失败队列对应的唯一 IEEE 受理编号')
                name = 'ieee/' + receipts[0] + '.json'
                exports.append((root / '.zhiyue/batches' / batch / name, name, jobs))
        if batch.endswith('e1ee420e'):
            key = 'item:' + batch + ':I0002:parser_warnings'
            exports.append((work / 'pdf-verification.json', '复验/L867.json', {key: original[key]}))
        with lock(root / '.zhiyue/batches' / f'.{batch}.lock'), library_lock(root):
            directory, state = batches.read(root, batch)
            changed = False
            for item in state['entries']:
                if (item['status'] == 'archived' and item.get('failure_reason') and item.get('events') and
                        item['events'][-1].get('event') == 'local_archive_reused'):
                    item['failure_reason'] = None
                    item.pop('next_retry_at', None)
                    changed = True
            if changed:
                batches.write(root, directory, state, locked=True)
            with database.transaction(root, locked=True) as db:
                for source, dest, jobs in exports:
                    publish(root, batch, source, dest, jobs, db)
            print(batch, sum(len(x[2]) for x in exports))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('work', type=Path, help='含 baseline.json、original 及实际复验报告的备份目录')
    run(parser.parse_args().work.resolve())
