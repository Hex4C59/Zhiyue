"""Node 服务与文献库数据库之间的业务操作入口。"""
import hashlib
import json
from pathlib import Path
import sys

# 本脚本与 discovery、abstracts_store 同目录；同时需要 downloader 下的 common、library 等。
# 不能覆盖 sys.path：否则同目录模块会因当前工作目录不同而导入失败。
_HERE = Path(__file__).resolve().parent
for _entry in (str(_HERE), str(_HERE.parents[1] / 'downloader')):
    if _entry not in sys.path:
        sys.path.insert(0, _entry)
import discovery as search_records
import abstracts_store
import diagnostics_store
import download_history
from common import atomic_text, load, normalize_doi, save
from library.catalog import md_rows, pick, publication_time
from storage import database, records
from storage.locking import library_lock


def save_note(root, payload):
    with library_lock(root):
        path = root / payload['path']
        if (not path.is_relative_to(root / 'notes') or path.suffix.lower() not in ('.md', '.txt') or
                path.resolve(strict=True) != path or not path.is_file()):
            raise ValueError('笔记路径无效。')
        if path.stat().st_size > 3_000_000:
            raise ValueError('笔记过大，请在外部编辑器中打开。')
        original = path.read_bytes()
        if hashlib.sha256(original).hexdigest() != payload['revision']:
            return {'saved': False}
        text = payload['text'].replace('\r\n', '\n')
        if b'\r\n' in original and b'\n' not in original.replace(b'\r\n', b''):
            text = text.replace('\n', '\r\n')
        bom = original.startswith(b'\xef\xbb\xbf')
        if len(text.encode('utf-8')) + (3 if bom else 0) > 3_000_000:
            raise ValueError('笔记正文过大。')
        atomic_text(path, text, bom=bom)
        return {'saved': True}


def save_publication(root, payload):
    paper_id, pub = payload['id'], payload['publication']
    doi = normalize_doi(pub['doi'])
    # 来源记录原本缺 DOI 时，只有在用户从候选里选定后才允许补写。
    adopt = normalize_doi(payload.get('adoptDoi')) if payload.get('adoptDoi') is not None else ''
    adopt_venue = payload.get('adoptVenue') if isinstance(payload.get('adoptVenue'), str) else ''
    # 无 DOI 的旧会议论文只能写入期刊或会议与快照，不伪装成已有 DOI。
    record_only = bool(adopt_venue) and not adopt
    with database.transaction(root) as db:
        row = db.execute('SELECT details FROM catalog_papers WHERE id=?', (paper_id,)).fetchone()
        paper = json.loads(row[0]) if row else {}
        source = paper.get('source_record')
        current = normalize_doi(paper.get('doi'))
        if adopt:
            if current or adopt != doi:
                raise ValueError('文献已有 DOI 或与所选候选不符，请刷新列表。')
        elif record_only:
            if current or doi or payload['publication'].get('doi'):
                raise ValueError('该记录含 DOI，请改用 DOI 写入。')
        elif not source or source != payload['source'] or not doi or doi != paper.get('doi'):
            raise ValueError('文献的 DOI 或主来源已变更，请刷新列表。')
        path = root / source
        if (not path.is_relative_to(root / 'papers') or not path.name.endswith('.来源.json') or
                path.resolve(strict=True) != path or not path.is_file()):
            raise ValueError('文献来源路径无效。')
        data = load(path)
        indexed = md_rows(root).get(paper_id, {}).get('pdfs', [])
        if ((indexed and indexed[0][1] != root / paper['file']) or
                pick(data, '文献编号', 'literature_id', default=paper_id) != paper_id or
                (not adopt and not record_only and normalize_doi(pick(data, 'DOI', 'doi')) != doi) or
                (adopt and normalize_doi(pick(data, 'DOI', 'doi')) not in ('', adopt))):
            raise ValueError('来源记录已变更，请重建索引后重试。')
        if adopt:
            # 来源记录写入后目录重建才能读到 DOI，这里先同步内存中的主记录和版本。
            data['DOI'] = adopt
            paper['doi'] = adopt
        previous = data.get('Crossref出版信息')
        if isinstance(previous, dict) and previous.get('doi') == doi and publication_time(previous) > publication_time(pub):
            pub = previous
        data['Crossref出版信息'] = pub
        data.pop('出版信息待查原因', None)
        if adopt:
            data['DOI'] = adopt
        # 来源记录中的期刊或会议字段是索引重建时的依据，与快照同时写入。
        if adopt or record_only:
            data['期刊或会议'] = adopt_venue or pub['venue']
        save(path, data)
        # 同编号的其他版本可能已有更新的快照，与 catalog 重建时的选择一致。
        latest = pub
        for position, text in db.execute('SELECT position,details FROM catalog_versions WHERE paper_id=?', (paper_id,)):
            version = json.loads(text)
            if version.get('source_record') == source:
                version['publication'] = pub
                version.pop('publicationNote', None)
                if adopt:
                    version['doi'] = adopt
                db.execute('UPDATE catalog_versions SET details=? WHERE paper_id=? AND position=?',
                           (records.encode(version), paper_id, position))
            other = version.get('publication')
            if isinstance(other, dict) and other.get('doi') == doi and publication_time(other) > publication_time(latest):
                latest = other
        paper['publication'] = latest
        paper.pop('publicationNote', None)
        if adopt:
            paper['doi'] = doi
        if adopt or record_only:
            paper['venue'] = adopt_venue or pub['venue']
        db.execute('UPDATE catalog_papers SET details=? WHERE id=?', (records.encode(paper), paper_id))
        return latest


def execute(root, operation, payload):
    if operation == 'diagnostics.read':
        return diagnostics_store.read(root)
    if operation == 'diagnostics.append':
        return diagnostics_store.append(root, payload['entries'])
    if operation in ('abstracts.read', 'abstracts.save'):
        return abstracts_store.operation(root, operation, payload)
    if operation == 'discovery.arxiv':
        return search_records.parse_arxiv(payload['xml'])
    if operation == 'catalog.primary':
        with database.reader(root) as db:
            row = db.execute('SELECT file FROM catalog_papers WHERE id=?', (payload['id'],)).fetchone()
            return row[0] if row else None
    if operation == 'publication.save':
        return save_publication(root, payload)
    if operation == 'note.save':
        return save_note(root, payload)
    if operation == 'init':
        with database.transaction(root):
            return None
    if operation in ('jobs.read', 'uploads.read', 'catalog.read', 'state.read',
                     'batches.read', 'batches.list', 'batches.summary'):
        if not database.database_path(root).exists():
            with database.transaction(root):
                pass
        with database.reader(root) as db:
            if operation == 'jobs.read':
                return records.jobs_read(db)
            if operation == 'uploads.read':
                return records.uploads_read(db)
            if operation == 'catalog.read':
                catalog = records.catalog_read(db) or {'records': [], 'issues': [], 'record_count': 0,
                                                        'schema_version': 1}
                # 摘要存于独立表，重建书目不影响；这里一次读入并注入记录。
                stored = abstracts_store.read_existing(db)
                for record in catalog.get('records', []):
                    doi = normalize_doi(record.get('doi'))
                    entry = stored.get(doi) if doi else None
                    record['abstract'] = entry['abstract'] if entry else ''
                    record['abstractSource'] = entry['source'] if entry else ''
                return catalog
            if operation == 'state.read':
                return records.state_read(db)
            if operation == 'batches.read':
                return records.batch_read(db, payload['id'])
            if operation == 'batches.summary':
                return download_history.summaries(db, payload['id'])
            return download_history.summaries(db)
    with database.transaction(root) as db:
        if operation == 'downloads.remove':
            return download_history.remove(db, payload)
        if operation == 'batches.history':
            return download_history.update(db, payload)
        if operation == 'discovery.filter':
            return search_records.filter_candidates(db, payload)
        if operation == 'discovery.round':
            return search_records.save_round(db, payload)
        if operation == 'discovery.judge':
            return search_records.judge(db, payload)
        if operation == 'discovery.export':
            return search_records.export_pool(db, payload)
        if operation == 'discovery.next':
            return search_records.next_page(db, payload)
        if operation == 'discovery.progress':
            return search_records.saved_progress(db, tuple(payload['scope']))
        if operation.startswith('translation.progress.'):
            db.execute('''CREATE TABLE IF NOT EXISTS translation_progress (
                scope TEXT, position INTEGER, original TEXT NOT NULL, translated TEXT NOT NULL,
                paperId TEXT NOT NULL, generation TEXT NOT NULL, PRIMARY KEY(scope,position))''')
            db.execute('CREATE INDEX IF NOT EXISTS translation_progress_round ON translation_progress(paperId,generation)')
            if operation == 'translation.progress.read':
                return [tuple(row) for row in db.execute(
                    'SELECT position,original,translated FROM translation_progress WHERE scope=?', (payload['scope'],))]
            if operation == 'translation.progress.save':
                db.executemany('INSERT OR REPLACE INTO translation_progress VALUES (?,?,?,?,?,?)',
                               ((payload['scope'], idx, original, text, payload['paperId'], payload['generation'])
                                for idx, original, text in payload['parts']))
                return
            raise ValueError('未知翻译进度操作。')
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
