"""下载中心的批次摘要与每库列表可见性。"""
import json


BUSY_BATCHES = "SELECT batch FROM download_jobs WHERE batch IS NOT NULL AND status IN ('queued', 'running')"
REMOVABLE_STATES = {'failed', 'needs_metadata', 'needs_review', 'needs_access', 'retry_later'}


def removable(summary):
    return bool(summary['entries']) and REMOVABLE_STATES.issuperset(summary['counts'])


def summaries(db, batch=None):
    """列表与任务结果共用条目统计，单批核对不受列表可见性影响。"""
    params = (batch,) if batch is not None else ()
    headers = 'SELECT id,details FROM download_batches' + (' WHERE id=?' if params else '')
    result = {key: {'batch': key, 'scope_note': json.loads(details).get('scope_note', ''), 'counts': {}, 'entries': 0}
              for key, details in db.execute(headers + ' ORDER BY id DESC', params)}
    items = 'SELECT batch_id,status,count(*) FROM download_items' + (' WHERE batch_id=?' if params else '')
    for key, status, count in db.execute(items + ' GROUP BY batch_id,status', params):
        result[key]['counts'][status] = count
        result[key]['entries'] += count
    if batch is not None:
        return result.get(batch)
    # 旧库可缺少任一可见性表，读取不升级数据库。
    tables = {name for name, in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    busy = {key for key, in db.execute(BUSY_BATCHES)}
    if 'download_history' in tables:
        for key, in db.execute('SELECT batch FROM download_history'):
            if key not in busy:
                result[key]['hidden'] = True
    if 'download_removed_batches' in tables:
        for key, in db.execute('SELECT batch FROM download_removed_batches'):
            del result[key]
    for key, summary in result.items():
        if key not in busy and removable(summary):
            summary['canRemove'] = True
    return list(result.values())


def ensure_visibility(db):
    db.execute('''CREATE TABLE IF NOT EXISTS download_history (
               batch TEXT PRIMARY KEY REFERENCES download_batches(id) ON DELETE CASCADE)''')
    db.execute('''CREATE TABLE IF NOT EXISTS download_removed_batches (
               batch TEXT PRIMARY KEY REFERENCES download_batches(id) ON DELETE CASCADE)''')
    # 新执行记录和列表重新出现同时提交。旧任务的 UPSERT、历史恢复不会撤销删除。
    db.execute('''CREATE TRIGGER IF NOT EXISTS download_batch_requeued AFTER INSERT ON download_jobs
               WHEN NEW.batch IS NOT NULL AND NEW.status IN ('queued','running') BEGIN
               DELETE FROM download_removed_batches WHERE batch=NEW.batch; END''')


def listed(db, batch):
    return db.execute('''SELECT 1 FROM download_batches WHERE id=?
                      AND id NOT IN (SELECT batch FROM download_removed_batches)''', (batch,)).fetchone()


def update(db, payload):
    """在调用方的库写事务内检查资格，返回本次发生变更的编号。"""
    action = payload['action']
    ensure_visibility(db)
    if action == 'hide-archived':
        rows = db.execute(f'''INSERT INTO download_history(batch)
            SELECT batch_id FROM download_items WHERE batch_id NOT IN ({BUSY_BATCHES})
            AND batch_id NOT IN (SELECT batch FROM download_removed_batches)
            GROUP BY batch_id HAVING COUNT(*) = SUM(status = 'archived')
            ON CONFLICT(batch) DO NOTHING RETURNING batch''')
    else:
        batch = (payload['batch'],)
        if not listed(db, payload['batch']):
            return {'error': 'missing'}
        if action == 'restore':
            rows = db.execute('DELETE FROM download_history WHERE batch=? RETURNING batch', batch)
        elif action == 'hide':
            if db.execute(f'{BUSY_BATCHES} AND batch=? LIMIT 1', batch).fetchone():
                return {'error': 'busy'}
            rows = db.execute('INSERT INTO download_history VALUES (?) ON CONFLICT(batch) DO NOTHING RETURNING batch',
                              batch)
        else:
            raise ValueError('下载批次历史操作无效。')
    return {'batches': sorted(row[0] for row in rows)}


def remove(db, payload):
    """任务删除父子记录，批次只写列表标记。资格检查和写入共用库锁及事务。"""
    if 'jobId' in payload:
        key = (payload['jobId'],)
        row = db.execute('SELECT status,batch FROM download_jobs WHERE id=?', key).fetchone()
        if not row:
            return {'error': 'missing'}
        if row['status'] != 'failed' or not (row['batch'] or '').strip():
            return {'error': 'ineligible'}
        db.execute('DELETE FROM download_steps WHERE job_id=?', key)
        db.execute('DELETE FROM download_results WHERE job_id=?', key)
        db.execute('DELETE FROM download_jobs WHERE id=?', key)
    else:
        batch = payload['batch']
        ensure_visibility(db)
        if not listed(db, batch):
            return {'error': 'missing'}
        if db.execute(f'{BUSY_BATCHES} AND batch=? LIMIT 1', (batch,)).fetchone() or not removable(summaries(db, batch)):
            return {'error': 'ineligible'}
        db.execute('INSERT INTO download_removed_batches VALUES (?)', (batch,))
        db.execute('DELETE FROM download_history WHERE batch=?', (batch,))
    return {'removed': True}
