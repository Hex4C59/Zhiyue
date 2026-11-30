"""每库摘要表：与书目解耦，重建 catalog 不清空，供本地检索按摘要匹配。"""
import re
from datetime import datetime, timezone

import library_db as database
from common import normalize_doi

SOURCES = ('openalex', 'crossref', 'manual', 'pdf', 'ocr')
# 来源优先级：数字越小越可信。ocr 最低，可被任何其他来源覆盖；ocr 不得覆盖它们。
PRIORITY = {'manual': 0, 'openalex': 1, 'crossref': 1, 'pdf': 2, 'ocr': 3}
MIN_LENGTH = 50
MAX_LENGTH = 4000


def now():
    return datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def ensure_table(db):
    db.execute('CREATE TABLE IF NOT EXISTS abstracts (doi TEXT PRIMARY KEY,abstract TEXT NOT NULL,'
               'source TEXT NOT NULL,fetched TEXT NOT NULL)')


def read_existing(db):
    """只读路径不能建表：表不存在时视为尚无摘要。"""
    exists = db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='abstracts'").fetchone()
    if not exists:
        return {}
    return {row[0]: {'abstract': row[1], 'source': row[2], 'fetched': row[3]}
            for row in db.execute('SELECT doi,abstract,source,fetched FROM abstracts')}


def read_all(db):
    """一次读出全部摘要，供 catalog.read 注入，避免每篇单独查库。"""
    ensure_table(db)
    return {row[0]: {'abstract': row[1], 'source': row[2], 'fetched': row[3]}
            for row in db.execute('SELECT doi,abstract,source,fetched FROM abstracts')}


def validate(item):
    if not isinstance(item, dict):
        raise ValueError('每条摘要须为对象。')
    doi = normalize_doi(item.get('doi'))
    if not doi:
        raise ValueError('摘要须带有效的 DOI。')
    abstract = item.get('abstract')
    if not isinstance(abstract, str):
        raise ValueError('摘要正文须为文本。')
    text = ' '.join(abstract.split())
    if len(text) < MIN_LENGTH:
        raise ValueError(f'摘要至少需要 {MIN_LENGTH} 个字符。')
    if len(text) > MAX_LENGTH:
        raise ValueError(f'摘要不能超过 {MAX_LENGTH} 个字符。')
    source = item.get('source')
    if source not in SOURCES:
        raise ValueError('摘要来源只能是 openalex、crossref 或 manual。')
    return doi, text, source


def operation(root, name, payload):
    if name == 'abstracts.read':
        wanted = payload.get('dois')
        if wanted is not None and (not isinstance(wanted, list) or
                                   not all(isinstance(value, str) for value in wanted)):
            raise ValueError('dois 须为字符串数组。')
        with database.reader(root) as db:
            stored = read_existing(db)
        if wanted is None:
            return stored
        return {doi: stored[doi] for doi in (normalize_doi(value) for value in wanted) if doi in stored}
    items = payload.get('items')
    if not isinstance(items, list) or not items or len(items) > 200:
        raise ValueError('一次须提交 1 至 200 条摘要。')
    rows = [validate(item) for item in items]
    at = now()
    with database.transaction(root) as db:
        ensure_table(db)
        db.executemany(
            'INSERT INTO abstracts VALUES (?,?,?,?) ON CONFLICT(doi) DO UPDATE SET'
            ' abstract=excluded.abstract,source=excluded.source,fetched=excluded.fetched'
            ' WHERE ? <= CASE source WHEN \'manual\' THEN 0 WHEN \'openalex\' THEN 1 WHEN \'crossref\' THEN 1'
            ' WHEN \'pdf\' THEN 2 ELSE 3 END',
            ((doi, text, source, at, PRIORITY[source]) for doi, text, source in rows))
        total = db.execute('SELECT COUNT(*) FROM abstracts').fetchone()[0]
    return {'saved': len(rows), 'total': total}
