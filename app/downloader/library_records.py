"""将应用记录映射到库内关系表。扩展字段按行保留。"""
import json
import re
from pathlib import Path


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'), allow_nan=False)


def identifier(row, field):
    value = row[field]
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f'记录缺少有效的 {field}')
    return value


def job_save(db, original):
    row = dict(original)
    key = identifier(row, 'id')
    status = identifier(row, 'status')
    if status not in ('queued', 'running', 'completed', 'partial', 'failed'):
        raise ValueError(f'{key} 的任务状态无效')
    for field in ('createdAt', 'updatedAt', 'title'):
        identifier(row, field)
    steps = row.pop('steps')
    if not isinstance(steps, list) or not all(isinstance(step, dict) for step in steps):
        raise ValueError(f'{key} 的执行步骤无效')
    results = {kind: row.pop(kind) for kind in ('result', 'moveResult') if kind in row}
    link = row.pop('classification', None)
    row.pop('id')
    row.pop('status')
    batch = row.pop('batch')
    db.execute('''INSERT INTO download_jobs VALUES (?,(SELECT COALESCE(MAX(position),-1)+1 FROM download_jobs),?,?,?,?,?)
               ON CONFLICT(id) DO UPDATE SET batch=excluded.batch,status=excluded.status,chat_id=excluded.chat_id,
               run_id=excluded.run_id,details=excluded.details''',
               (key, batch, status, identifier(link, 'chatId') if link is not None else None,
                identifier(link, 'runId') if link is not None else None, encode(row)))
    reconcile_children(db, 'download_steps', 'job_id=?', (key,),
                       [(key, i, encode(s)) for i, s in enumerate(steps)], 'INSERT INTO download_steps VALUES (?,?,?)')
    reconcile_children(db, 'download_results', 'job_id=?', (key,),
                       [(key, k, encode(v)) for k, v in results.items()], 'INSERT INTO download_results VALUES (?,?,?)')


def reconcile_children(db, table, where, params, desired, insert):
    """同一个父项内部按顺序比对，只有发生变化才替换子行。"""
    existing = [tuple(row) for row in db.execute(f'SELECT * FROM {table} WHERE {where} ORDER BY rowid', params)]
    if desired != existing:
        db.execute(f'DELETE FROM {table} WHERE {where}', params)
        db.executemany(insert, desired)


def jobs_read(db):
    jobs = {}
    for row in db.execute('SELECT * FROM download_jobs ORDER BY position'):
        job = dict(json.loads(row['details']), id=row['id'], batch=row['batch'], status=row['status'], steps=[])
        if row['chat_id'] is not None:
            job['classification'] = {'chatId': row['chat_id'], 'runId': row['run_id']}
        jobs[row['id']] = job
    for key, _, detail in db.execute('SELECT * FROM download_steps ORDER BY job_id,position'):
        jobs[key]['steps'].append(json.loads(detail))
    for key, kind, detail in db.execute('SELECT * FROM download_results'):
        jobs[key][kind] = json.loads(detail)
    return list(jobs.values())


def upload_record(row, root):
    identifier(row, 'id')
    for key in ('name', 'mime', 'createdAt', 'path'):
        identifier(row, key)
    if type(row['size']) is not int or row['size'] < 0:
        raise ValueError(f"{row['id']} 的上传大小无效")
    path = root / row['path']
    directory = root / '.zhiyue/data/uploads'
    if path.parent != directory or path.resolve() != path or directory.resolve() != directory:
        raise ValueError(f"{row['id']} 的上传路径越界：{path}")
    return {**row, 'path': path.relative_to(root).as_posix()}


def upload_add(db, row):
    db.execute('INSERT INTO uploads VALUES (:id,:name,:mime,:size,:path,:createdAt)', row)


def uploads_read(db):
    return [dict(row) for row in db.execute('SELECT * FROM uploads ORDER BY rowid')]


def state_patch(db, paper, fields):
    if not re.fullmatch(r'L\d+', paper) or set(fields) - {'readStatus','starred'}:
        raise ValueError('阅读状态或文献编号无效')
    db.execute('INSERT OR IGNORE INTO paper_state(id) VALUES (?)', (paper,))
    if 'readStatus' in fields:
        db.execute('UPDATE paper_state SET read_status=? WHERE id=?', (fields['readStatus'], paper))
    if 'starred' in fields:
        if type(fields['starred']) is not bool:
            raise ValueError(f'{paper} 的收藏标志无效')
        db.execute('UPDATE paper_state SET starred=? WHERE id=?', (fields['starred'], paper))
    return state_read(db, paper)[paper]


def state_read(db, paper=None):
    rows = db.execute('SELECT * FROM paper_state WHERE id=?', (paper,)) if paper else db.execute('SELECT * FROM paper_state')
    return {key: {'readStatus': status, 'starred': bool(starred)} for key, status, starred in rows}


def batch_save(db, state):
    batch = identifier(state, 'batch_id')
    entries = state['entries']
    if not isinstance(entries, list):
        raise ValueError(f'{batch} 的条目列表无效')
    keys = [identifier(entry, 'item_id') for entry in entries]
    if len(set(keys)) != len(keys):
        raise ValueError(f'{batch} 存在重复条目编号')
    header = {k: v for k, v in state.items() if k != 'entries'}
    db.execute('''INSERT INTO download_batches VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET
               category=excluded.category,details=excluded.details''', (batch, state.get('category'), encode(header)))
    old = {row['id']: row for row in db.execute('SELECT * FROM download_items WHERE batch_id=?', (batch,))}
    for key in old.keys() - set(keys):
        db.execute('DELETE FROM download_related WHERE batch_id=? AND item_id=?', (batch, key))
        db.execute('DELETE FROM download_items WHERE batch_id=? AND id=?', (batch, key))
    for i, key in enumerate(keys):
        if key in old and i != old[key]['position']:
            db.execute('UPDATE download_items SET position=? WHERE batch_id=? AND id=?', (-i-1, batch, key))
    for i, entry in enumerate(entries):
        row = dict(entry)
        related = row.pop('related', None)
        if related is not None:
            row['related'] = []
        values = (batch, keys[i], i, identifier(row, 'status'), row.get('literature_id'), row.get('file'), encode(row))
        if keys[i] not in old or values != tuple(old[keys[i]]):
            db.execute('''INSERT INTO download_items VALUES (?,?,?,?,?,?,?) ON CONFLICT(batch_id,id) DO UPDATE SET
                       position=excluded.position,status=excluded.status,paper_id=excluded.paper_id,file=excluded.file,
                       details=excluded.details''', values)
        reconcile_children(db, 'download_related', 'batch_id=? AND item_id=?', (batch, keys[i]),
                           [(batch, keys[i], j, r.get('literature_id'), r.get('file'), encode(r))
                            for j, r in enumerate(related or [])], 'INSERT INTO download_related VALUES (?,?,?,?,?,?)')


def batch_read(db, batch):
    row = db.execute('SELECT details FROM download_batches WHERE id=?', (batch,)).fetchone()
    if row is None:
        raise ValueError(f'批次不存在：{batch}')
    entries = {k: json.loads(v) for k, v in db.execute(
        'SELECT id,details FROM download_items WHERE batch_id=? ORDER BY position', (batch,))}
    for key, details in db.execute('SELECT item_id,details FROM download_related WHERE batch_id=? ORDER BY position', (batch,)):
        entries[key]['related'].append(json.loads(details))
    return {**json.loads(row[0]), 'entries': list(entries.values())}


def catalog_save(db, catalog):
    for table in ('catalog_versions', 'catalog_papers', 'catalog_meta', 'catalog_issues'):
        db.execute(f'DELETE FROM {table}')
    header = {k: v for k, v in catalog.items() if k not in ('records', 'issues')}
    db.execute('INSERT INTO catalog_meta VALUES (1,?)', (encode(header),))
    for i, record in enumerate(catalog['records']):
        row = dict(record)
        key = identifier(row, 'literature_id')
        versions = row.pop('versions', None)
        if versions is not None:
            row['versions'] = []
        file = row.get('file')
        db.execute('INSERT INTO catalog_papers VALUES (?,?,?,?,?,?)',
                   (key, i, row.get('doi'), file, Path(file).parent.as_posix() if file else None, encode(row)))
        db.executemany('INSERT INTO catalog_versions VALUES (?,?,?,?)',
                       ((key, j, v.get('file'), encode(v)) for j, v in enumerate(versions or [])))
    db.executemany('INSERT INTO catalog_issues VALUES (?,?)', ((i, encode(v)) for i, v in enumerate(catalog['issues'])))


def catalog_read(db):
    meta = db.execute('SELECT details FROM catalog_meta').fetchone()
    if meta is None:
        return None
    records = {k: json.loads(v) for k, v in db.execute('SELECT id,details FROM catalog_papers ORDER BY position')}
    for paper, detail in db.execute('SELECT paper_id,details FROM catalog_versions ORDER BY position'):
        records[paper]['versions'].append(json.loads(detail))
    issues = [json.loads(row[0]) for row in db.execute('SELECT details FROM catalog_issues ORDER BY position')]
    return {**json.loads(meta[0]), 'records': list(records.values()), 'issues': issues}
