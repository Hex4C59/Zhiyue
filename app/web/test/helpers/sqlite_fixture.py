"""向隔离测试库写入书目和批次夹具。"""
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'downloader'))
import library_db
import library_records

root, kind = Path(sys.argv[1]), sys.argv[2]
value = json.load(sys.stdin)
with library_db.transaction(root) as db:
    if kind == 'catalog':
        library_records.catalog_save(db, {'issues': [], **value})
    elif kind == 'batch':
        library_records.batch_save(db, value)
    elif kind == 'mismatch':
        db.execute('UPDATE download_batches SET details=? WHERE id=?', (json.dumps(value['state']), value['id']))
    else:
        raise ValueError(kind)
