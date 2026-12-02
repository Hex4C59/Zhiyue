"""在库写锁内保留最近的应用诊断，查看时一并读取已有的任务失败与核验警告。"""
from datetime import datetime, timezone
import json

from storage import database
import diagnostic_reviews


LIMIT = 300


def append(root, entries):
    with database.transaction(root) as db:
        db.execute('''CREATE TABLE IF NOT EXISTS app_diagnostics (
            id INTEGER PRIMARY KEY, createdAt TEXT NOT NULL, level TEXT NOT NULL CHECK(level IN ('warning','error')),
            source TEXT NOT NULL CHECK(source IN ('http','frontend')), context TEXT NOT NULL,
            status INTEGER, message TEXT NOT NULL)''')
        db.executemany('''INSERT INTO app_diagnostics (createdAt,level,source,context,status,message)
                          VALUES (:createdAt,:level,:source,:context,:status,:message)''', entries)
        db.execute('DELETE FROM app_diagnostics WHERE id <= (SELECT max(id) FROM app_diagnostics) - ?', (LIMIT,))


def entry(key, when, level, source, context, message):
    # 核验时间可带本地时区，统一为 UTC 后才能与 JS 写入的时间按字典序合并。
    utc = None
    if isinstance(when, str):
        try:
            time = datetime.fromisoformat(when)
        except ValueError:
            time = None
        if time and time.tzinfo:
            utc = time.astimezone(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')
    return dict(id=key, createdAt=utc, level=level, source=source, context=context, status=None,
                message=str(message or '')[:2048])


def task_entries(db):
    for key, status, text in db.execute('''SELECT id,status,details FROM download_jobs WHERE status IN ('failed','partial')
            ORDER BY julianday(json_extract(details,'$.updatedAt')) DESC,position DESC LIMIT ?''', (LIMIT,)):
        job = json.loads(text)
        # 命令退出码保存在 error，下载器给出的具体原因通常在它前面的一行。
        log = job.get('log')
        lines = log.splitlines() if isinstance(log, str) else []
        reason = next((line.strip() for line in reversed(lines) if line.lstrip().startswith(('错误：', '错误:'))), None)
        fallback = '任务失败，请查看任务日志。' if status == 'failed' else '部分条目未完成，请查看任务日志。'
        yield entry(f'job:{key}', job.get('updatedAt'), 'error' if status == 'failed' else 'warning',
                    'download', key, reason or job.get('error') or fallback)
    for key, paper, when, reason in db.execute('''SELECT id,paperId,updatedAt,error FROM translation_jobs
            WHERE status='failed' ORDER BY updatedAt DESC,id DESC LIMIT ?''', (LIMIT,)):
        yield entry(f'translation:{key}', when, 'error', 'translation', paper, reason or '翻译失败。')
    for row, path, message in db.execute('SELECT rowid,path,message FROM translation_diagnostics ORDER BY rowid LIMIT ?',
                                         (LIMIT,)):
        yield entry(f'backfill:{row}', None, 'warning', 'translation', path.split('/')[0], message)
    yield from item_entries(db)


def item_entries(db):
    # 成功退出的下载命令也可能有失败条目。渲染器把正常的 pypdfium2 渠道说明也写在 warning 字段。
    rows = db.execute('''SELECT batch_id,id,paper_id,status,json_extract(details,'$.failure_reason'),
            json_extract(details,'$.validation') FROM download_items WHERE status='failed'
            OR length(json_extract(details,'$.validation.error'))>0
            OR length(json_extract(details,'$.validation.parser_warnings'))>0
            OR length(json_extract(details,'$.validation.text_extraction_warning'))>0
            OR EXISTS (SELECT 1 FROM json_each(details,'$.validation.renders') WHERE json_extract(value,'$.exit_code')!=0
                OR coalesce(json_extract(value,'$.warning'),'') NOT IN ('','使用便携 Python 的 pypdfium2 渲染'))
            ORDER BY julianday(json_extract(details,'$.validation.checked_at')) DESC,batch_id,id LIMIT ?''', (LIMIT,))
    for batch, item, paper, status, reason, encoded in rows:
        check = json.loads(encoded) if encoded else {}
        key, when, label = f'item:{batch}:{item}', check.get('checked_at'), f'{paper or batch} · {item}'
        if status == 'failed' or check.get('error'):
            yield entry(key, when, 'error', 'download', label, check.get('error') or reason or '条目下载失败。')
        for field in ('parser_warnings', 'text_extraction_warning'):
            if check.get(field):
                yield entry(f'{key}:{field}', when, 'warning', 'download', label, check[field])
        for index, render in enumerate(check.get('renders', [])):
            warning = (render.get('warning') or '').strip()
            if render.get('exit_code') or (warning and warning != '使用便携 Python 的 pypdfium2 渲染'):
                page = render.get('pdf_page_order')
                message = warning or f"渲染失败，退出码 {render['exit_code']}"
                yield entry(f'{key}:render:{index}', when, 'warning', 'download', label, f'第 {page} 页：{message}')


def read(root):
    with database.reader(root) as db:
        rows = []
        if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='app_diagnostics'").fetchone():
            rows = [dict(row, id=f"app:{row['id']}") for row in db.execute(
                'SELECT * FROM app_diagnostics ORDER BY id DESC LIMIT ?', (LIMIT,))]
        rows.extend(task_entries(db))
        diagnostic_reviews.apply(root, db, rows)
        # 回填扫描每次启动都会重算，无时间的现存提醒另外列出，避免被大量近期请求挤走。
        dated = sorted((row for row in rows if row['createdAt']), key=lambda row: row['createdAt'], reverse=True)
        undated = [row for row in rows if not row['createdAt']]
        return dated[:LIMIT] + undated[:LIMIT]
