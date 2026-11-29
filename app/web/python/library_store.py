"""Node 服务与文献库数据库之间的业务操作入口。"""
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'downloader'))
import library_db as database
import library_records as records


def execute(root, operation, payload):
    if operation == 'init':
        with database.transaction(root):
            return None
    if operation in ('jobs.read', 'uploads.read', 'catalog.read', 'state.read', 'batches.read', 'batches.list'):
        if not database.database_path(root).exists():
            with database.transaction(root):
                pass
        with database.reader(root) as db:
            if operation == 'jobs.read':
                return records.jobs_read(db)
            if operation == 'uploads.read':
                return records.uploads_read(db)
            if operation == 'catalog.read':
                return records.catalog_read(db) or {'records': [], 'issues': [], 'record_count': 0, 'schema_version': 1}
            if operation == 'state.read':
                return records.state_read(db)
            if operation == 'batches.read':
                return records.batch_read(db, payload['id'])
            return [{'batch': key, 'entries': sum(header.get('counts', {}).values()), 'counts': header.get('counts', {}),
                     'scope_note': header.get('scope_note', '')} for key, text in
                    db.execute('SELECT id,details FROM download_batches ORDER BY id DESC') for header in [json.loads(text)]]
    with database.transaction(root) as db:
        if operation == 'jobs.save':
            for job in payload['jobs']:
                records.job_save(db, job)
        elif operation == 'uploads.add':
            records.upload_add(db, records.upload_record(payload, root))
        elif operation == 'state.patch':
            return records.state_patch(db, payload['id'], payload['fields'])
        else:
            raise ValueError('未知文献库操作')


if __name__ == '__main__':
    try:
        print(json.dumps(execute(Path(sys.argv[1]).resolve(strict=True), sys.argv[2], json.load(sys.stdin)),
                         ensure_ascii=False))
    except Exception as exc:
        sys.exit(f'文献库操作失败：{exc}')
