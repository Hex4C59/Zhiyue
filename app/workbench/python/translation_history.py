"""在库写锁内按事务保存翻译历史，JSON 通过标准输入输出传递。"""
import hashlib
import json
import os
import re
from datetime import datetime, timezone
import sqlite3
import sys
from contextlib import closing
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'downloader'))
from storage import database

FIELDS = ('id', 'paperId', 'model', 'batchId', 'key', 'status', 'percent', 'stage',
          'createdAt', 'updatedAt', 'reason', 'error')
COLUMNS = ','.join(FIELDS)
VALUES = ','.join('?' for _ in FIELDS)
MUTABLE = ','.join(f'{k}=excluded.{k}' for k in ('key', 'status', 'percent', 'stage', 'updatedAt', 'reason', 'error'))


def save(db, payload, *, release_progress=True):
    for record in payload.get('batches', []):
        batch = record['batch']
        db.execute('INSERT INTO translation_batches VALUES (?,?,?,?,?,?,?)',
                   (batch['id'], batch['requestId'], record['signature'], batch['model'], batch['regenerate'],
                    batch['createdAt'], record['cancelRequested']))
        db.executemany('INSERT INTO translation_members VALUES (?,?,?,?)',
                       ((batch['id'], i, paper, job) for i, (paper, job) in
                        enumerate(zip(batch['paperIds'], batch['jobIds'], strict=True))))
    for batch_id in payload.get('cancelled', []):
        db.execute('UPDATE translation_batches SET cancelled=1 WHERE id=?', (batch_id,))
    command = f'INSERT INTO translation_jobs ({COLUMNS}) VALUES ({VALUES})'
    if payload.get('update'):
        command += f' ON CONFLICT(id) DO UPDATE SET {MUTABLE}'
    jobs = payload.get('jobs', [])
    db.executemany(command, (tuple(job.get(k) for k in FIELDS) for job in jobs))
    # 发布和终态写入分离；只在完成状态提交时回收该轮次的译段。
    finished = [(job['paperId'], job['key']) for job in jobs if job['status'] == 'completed' and job.get('key')]
    if release_progress and finished and db.execute(
            "SELECT 1 FROM sqlite_master WHERE name='translation_progress'").fetchone():
        db.executemany('DELETE FROM translation_progress WHERE paperId=? AND generation=?', finished)


def snapshot(db):
    jobs = [{k: v for k, v in dict(row).items() if v is not None or k == 'key'}
            for row in db.execute('SELECT * FROM translation_jobs ORDER BY createdAt,id')]
    records = {}
    for row in db.execute('SELECT * FROM translation_batches ORDER BY createdAt,id'):
        batch = {k: row[k] for k in ('id', 'requestId', 'model', 'createdAt')}
        batch.update(regenerate=bool(row['regenerate']), jobIds=[], paperIds=[])
        records[row['id']] = dict(batch=batch, signature=row['signature'], cancelRequested=bool(row['cancelled']))
    for batch_id, _, paper, job in db.execute('SELECT * FROM translation_members ORDER BY batchId,position'):
        batch = records[batch_id]['batch']
        batch['paperIds'].append(paper)
        batch['jobIds'].append(job)
    return {'jobs': jobs, 'batches': list(records.values())}


def ordinary(path, directory=False):
    if path.resolve(strict=True) != path or not (path.is_dir() if directory else path.is_file()):
        raise ValueError(f'翻译历史路径无效：{path.name}')
    return path


def read_product(version):
    if not re.fullmatch(r'[0-9a-f]{64}', version.name):
        raise ValueError('译本编号无效')
    ordinary(version, True)
    manifest = ordinary(version / 'result.json')
    if manifest.stat().st_size > 16384 or ordinary(version / 'zh.md').stat().st_size == 0:
        raise ValueError('译本说明或正文大小异常')
    result = json.loads(manifest.read_text(encoding='utf-8'))
    if (not isinstance(result, dict) or result.get('key') != version.name or
            not re.fullmatch(r'[0-9a-f]{64}', str(result.get('sourceHash'))) or
            not isinstance(result.get('model'), str) or not result['model'].strip() or
            any(type(result.get(k)) is not int or result[k] < 0 for k in ('sections', 'images'))):
        raise ValueError('译本说明无效')
    finished = datetime.fromisoformat(result['completedAt'].replace('Z', '+00:00'))
    if not finished.tzinfo:
        raise ValueError('完成时间缺少时区')
    return result


def products(root, diagnostics):
    base = root / '.zhiyue' / 'data' / 'translations'
    if not os.path.lexists(base):
        return
    ordinary(base, True)
    for paper in sorted(base.iterdir()):
        try:
            if not re.fullmatch(r'L[0-9]{1,31}', paper.name):
                raise ValueError('文献编号无效')
            versions = sorted(ordinary(paper, True).iterdir())
        except (ValueError, OSError) as exc:
            diagnostics.append((paper.name, str(exc)))
            continue
        for version in versions:
            try:
                yield paper.name, read_product(version)
            except (ValueError, OSError, KeyError, TypeError, AttributeError) as exc:
                diagnostics.append((f'{paper.name}/{version.name}', str(exc)))


def delete_job(db, job_id):
    job = db.execute('SELECT * FROM translation_jobs WHERE id=?', (job_id,)).fetchone()
    if not job or job['batchId'] is not None:
        raise ValueError('单篇翻译记录不存在。')
    if job['status'] not in ('completed', 'skipped', 'cancelled', 'failed'):
        raise ValueError('请等待单篇翻译结束后再删除记录。')
    if job['status'] == 'completed' and job['key']:
        db.execute('INSERT OR IGNORE INTO translation_omitted_results VALUES (?,?)', (job['paperId'], job['key']))
    db.execute('DELETE FROM translation_jobs WHERE id=?', (job_id,))


def delete_batch(db, batch_id):
    if not db.execute('SELECT 1 FROM translation_batches WHERE id=?', (batch_id,)).fetchone():
        raise ValueError('翻译批次不存在。')
    active = db.execute('''SELECT 1 FROM translation_jobs WHERE batchId=? AND
                         status NOT IN ('completed','skipped','cancelled','failed') LIMIT 1''', (batch_id,)).fetchone()
    if active:
        raise ValueError('请等待翻译批次结束后再删除记录。')
    # 保留被清理成品的版本标识，供启动扫描识别用户已删除的历史。
    db.execute('''INSERT OR IGNORE INTO translation_omitted_results(paperId,key)
               SELECT paperId,key FROM translation_jobs WHERE batchId=? AND status='completed' AND key IS NOT NULL''',
               (batch_id,))
    db.execute('DELETE FROM translation_members WHERE batchId=?', (batch_id,))
    db.execute('DELETE FROM translation_jobs WHERE batchId=?', (batch_id,))
    db.execute('DELETE FROM translation_batches WHERE id=?', (batch_id,))


def recovered_job(paper, result):
    key = result['key']
    job_id = 'result-' + hashlib.sha256(f'{paper}/{key}'.encode()).hexdigest()
    return dict(id=job_id, paperId=paper, key=key, model=result['model'], status='completed', percent=100,
                stage='从已有译本恢复', createdAt=result['completedAt'], updatedAt=result['completedAt'])


def ensure_omitted(db):
    db.execute('''CREATE TABLE IF NOT EXISTS translation_omitted_results
               (paperId TEXT NOT NULL,key TEXT NOT NULL,PRIMARY KEY(paperId,key))''')


def backfill_version(db, root, paper, key):
    """调用方持有库写锁和事务。只回填指定成品及其扫描诊断，运行中的同键任务仍拥有其译段。"""
    if not re.fullmatch(r'L[0-9]{1,31}', paper) or not re.fullmatch(r'[0-9a-f]{64}', key):
        raise ValueError('翻译历史版本路径无效')
    result = read_product(root / '.zhiyue/data/translations' / paper / key)
    ensure_omitted(db)
    pair = paper, key
    if db.execute('SELECT 1 FROM translation_omitted_results WHERE paperId=? AND key=?', pair).fetchone():
        history = 'omitted'
    elif db.execute("SELECT 1 FROM translation_jobs WHERE paperId=? AND key=? AND status='completed'", pair).fetchone():
        history = 'existing'
    else:
        save(db, {'jobs': [recovered_job(paper, result)]}, release_progress=False)
        history = 'added'
    removed = db.execute('DELETE FROM translation_diagnostics WHERE path=?', (f'{paper}/{key}',)).rowcount
    return {'history': history, 'diagnosticsRemoved': removed}


def recover(db, root):
    diagnostics = []
    results = {(paper, r['key']): r for paper, r in products(root, diagnostics)}
    now = datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')
    represented = set(map(tuple, db.execute('SELECT paperId,key FROM translation_omitted_results')))
    for job in db.execute('SELECT * FROM translation_jobs').fetchall():
        pair = job['paperId'], job['key']
        if job['status'] == 'completed':
            represented.add(pair)
        if job['status'] not in ('queued', 'running', 'cancelling', 'saving'):
            continue
        result = results.get(pair)
        # 新成品携带发布者任务编号，旧成品同键并不能证明本次任务成功。
        if result and result.get('jobId') == job['id'] and result['model'] == job['model']:
            db.execute("UPDATE translation_jobs SET status='completed',percent=100,stage='翻译完成',updatedAt=? WHERE id=?",
                       (result['completedAt'], job['id']))
            represented.add(pair)
        else:
            db.execute("UPDATE translation_jobs SET status='failed',stage='上次翻译中断',error=?,updatedAt=? WHERE id=?",
                       ('可手动重试翻译。', now, job['id']))
    additions = []
    for (paper, key), result in results.items():
        if (paper, key) in represented:
            continue
        additions.append(recovered_job(paper, result))
    save(db, {'jobs': additions})
    db.execute('DELETE FROM translation_diagnostics')
    db.executemany('INSERT INTO translation_diagnostics VALUES (?,?)', diagnostics)
    return diagnostics


def execute(root, action, payload):
    root = root.resolve(strict=True)
    with database.transaction(root) as db:
        if action in ('load', 'deleteBatch', 'deleteJob'):
            ensure_omitted(db)
        if action == 'deleteJob':
            delete_job(db, payload['id'])
            return {}
        if action == 'deleteBatch':
            delete_batch(db, payload['id'])
            return {}
        if action == 'load':
            diagnostics = recover(db, root)
            return {**snapshot(db), 'diagnostics': diagnostics}
        if action != 'save':
            raise ValueError('未知翻译历史操作。')
        save(db, payload)
        return {}


if __name__ == '__main__':
    try:
        print(json.dumps(execute(Path(sys.argv[1]), sys.argv[2], json.load(sys.stdin)), ensure_ascii=False))
    except (OSError, sqlite3.Error, ValueError, RuntimeError) as exc:
        sys.exit(f'翻译历史读写失败：{exc}')
