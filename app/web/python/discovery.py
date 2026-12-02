"""在线检索的库内查重、候选池与逐页进度。

候选池按一篇文献一行保存，identity 取该文献的第一个可用标识（DOI > arXiv 编号 > 链接）。
discovery_keys 保存全部去重键（链接、DOI、arXiv 编号），用于跨来源与跨页查重。
"""
import json
import re
from datetime import datetime, timezone

from xml.etree import ElementTree
from library.metadata import arxiv_identity
from common import normalize_doi

VERDICTS = ('included', 'excluded', 'uncertain')
IDENTITY = ('doi:', 'arxiv:', 'url:')


def parse_arxiv(xml):
    if re.search(r'<!\s*(?:DOCTYPE|ENTITY)', xml, re.I):
        raise ValueError('arXiv 返回了无效的 Atom 文档。')
    atom = '{http://www.w3.org/2005/Atom}'
    feed = ElementTree.fromstring(xml)
    total = (feed.findtext('{http://a9.com/-/spec/opensearch/1.1/}totalResults') or '').strip()
    entries = feed.findall(atom + 'entry')
    if feed.tag != atom + 'feed' or not total.isdecimal():
        raise ValueError('arXiv 返回的 Atom 检索记录格式异常。')
    candidates = []
    for entry in entries:
        def field(key, limit):
            return ' '.join((entry.findtext(atom + key) or '').split())[:limit]
        ident, version = arxiv_identity(field('id', 250))
        if not ident:
            raise ValueError('arXiv 返回错误条目或无效编号。')
        submitted = field('published', 30)[:10]
        if not re.fullmatch(r'\d{4}-\d\d-\d\d', submitted):
            continue
        candidates.append(dict(title=field('title', 700), abstract=field('summary', 3000), arxivId=ident,
                               version=version, doi=normalize_doi(entry.findtext('{http://arxiv.org/schemas/atom}doi')),
                               submitted=submitted, year=int(submitted[:4]),
                               url='https://arxiv.org/abs/' + ident + version,
                               authors=[a.text.strip()[:140] for a in entry.findall(atom + 'author/' + atom + 'name')
                                        if a.text][:8],
                               venue='arXiv', type='preprint',
                               categories=[c.get('term') for c in entry.findall(atom + 'category')]))
    return dict(total=int(total), scanned=len(entries), candidates=candidates)


def title_key(value):
    return ''.join(c for c in str(value or '').casefold() if c.isalnum())


def now():
    return datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def identity_of(keys, value):
    """优先 DOI，其次 arXiv 编号，最后链接；都缺失时退回归一化题名。"""
    for prefix in IDENTITY:
        found = next((key for key in keys if key.startswith(prefix) and len(key) > len(prefix)), '')
        if found:
            return found
    title = title_key(value.get('title'))
    return 'title:' + title if title else ''


def ensure_tables(db):
    has_keys = db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='discovery_keys'").fetchone()
    if not has_keys:
        # 旧结构按 DOI / 链接 / arXiv 编号各写一行，导出会重复。
        # 这两张表只存在于未发布的开发版，内容可由重新检索复现，直接重建。
        db.execute('DROP TABLE IF EXISTS discovery_pool')
        db.execute('DROP TABLE IF EXISTS discovery_rounds')
    db.execute('CREATE TABLE IF NOT EXISTS discovery_rounds (chat TEXT,search TEXT,term TEXT,source TEXT,'
               'page INTEGER,candidates INTEGER NOT NULL,inLibrary INTEGER NOT NULL,repeated INTEGER NOT NULL,'
               'next INTEGER,at TEXT NOT NULL,PRIMARY KEY(chat,search,term,source,page))')
    db.execute('CREATE TABLE IF NOT EXISTS discovery_pool (chat TEXT,search TEXT,identity TEXT,source TEXT,'
               'page INTEGER,term TEXT,candidate TEXT NOT NULL,judgment TEXT,at TEXT NOT NULL,'
               'PRIMARY KEY(chat,search,identity))')
    db.execute('CREATE TABLE IF NOT EXISTS discovery_keys (chat TEXT,search TEXT,key TEXT,identity TEXT NOT NULL,'
               'PRIMARY KEY(chat,search,key))')
    # 检索式原文单独存一张窄表，避免每页重复写长字符串，也便于旧表缺列时补建。
    db.execute('CREATE TABLE IF NOT EXISTS discovery_terms (chat TEXT,search TEXT,term TEXT,query TEXT NOT NULL,'
               'fromYear INTEGER,toYear INTEGER,at TEXT NOT NULL,PRIMARY KEY(chat,search,term))')


def library_index(db):
    """一次读出库内全部主版本与其他版本的 DOI、arXiv 编号和归一化题名。"""
    dois, arxiv, titles = set(), set(), set()
    for row in db.execute('SELECT details FROM catalog_papers UNION ALL SELECT details FROM catalog_versions'):
        paper = json.loads(row[0])
        doi = normalize_doi(paper.get('doi'))
        if doi:
            dois.add(doi)
        for value in (paper.get('arxiv_id'), paper.get('source_url'), paper.get('landing_page')):
            ident = arxiv_identity(value)[0]
            if ident:
                arxiv.add(ident)
        title = title_key(paper.get('title'))
        if title:
            titles.add(title)
    return dois, arxiv, titles


def filter_candidates(db, payload):
    """按 DOI、arXiv 编号和归一化题名核对库内身份，再按 discovery_keys 判定跨页重复。"""
    scope = tuple(payload['scope'])
    owned_dois, owned_arxiv, owned_titles = library_index(db)
    ensure_tables(db)
    seen = {row[0] for row in db.execute('SELECT key FROM discovery_keys WHERE chat=? AND search=?', scope)}
    kept, counts = [], {'inLibrary': 0, 'uncertain': 0, 'repeated': 0}
    page_keys = set()
    for candidate in payload['candidates']:
        value, keys = candidate['value'], candidate['keys']
        doi = normalize_doi(value.get('doi'))
        ident = next((arxiv_identity(key.split(':', 1)[1])[0] for key in keys if key.startswith('arxiv:')), '')
        title = title_key(value.get('title'))
        if (doi and doi in owned_dois) or (ident and ident in owned_arxiv):
            counts['inLibrary'] += 1
            continue
        if title and title in owned_titles:
            counts['inLibrary' if value.get('doi') else 'uncertain'] += 1
            continue
        if any(key in seen or key in page_keys for key in keys):
            counts['repeated'] += 1
            continue
        page_keys.update(keys)
        kept.append(candidate)
    return {**counts, 'candidates': [candidate['value'] for candidate in kept]}


def saved_progress(db, scope):
    ensure_tables(db)
    pages = {}
    for chat, search, term, source, page in db.execute(
            'SELECT chat,search,term,source,page FROM discovery_rounds WHERE chat=? AND search=?', scope):
        entry = pages.setdefault((term, source), {'pages': set(), 'maxNext': None, 'inLibrary': 0})
        entry['pages'].add(page)
    for term, source, next_page, in_library in db.execute(
            'SELECT term,source,MAX(next),SUM(inLibrary) FROM discovery_rounds WHERE chat=? AND search=?'
            ' GROUP BY term,source', scope):
        entry = pages.get((term, source))
        if entry is not None:
            entry['maxNext'], entry['inLibrary'] = next_page, in_library or 0
    terms = []
    for (term, source), entry in pages.items():
        page = 1
        while page in entry['pages']:
            page += 1
        terms.append({'term': term, 'source': source, 'pages': len(entry['pages']),
                      'lastPage': max(entry['pages']), 'nextPage': page,
                      'maxNext': entry['maxNext'], 'inLibrary': entry['inLibrary']})
    labels = {row[0]: {'query': row[1], 'fromYear': row[2], 'toYear': row[3]} for row in db.execute(
        'SELECT term,query,fromYear,toYear FROM discovery_terms WHERE chat=? AND search=?', scope)}
    for item in terms:
        item.update(labels.get(item['term'], {'query': '', 'fromYear': None, 'toYear': None}))
    saved, unjudged, judged = db.execute(
        'SELECT COUNT(*),SUM(judgment IS NULL),SUM(judgment IS NOT NULL) FROM discovery_pool'
        ' WHERE chat=? AND search=?', scope).fetchone()
    return {'terms': terms, 'saved': saved, 'unjudged': unjudged or 0, 'judged': judged or 0}


def save_round(db, payload):
    """记录实际查过的页和本页新增候选；一篇文献只写一条主记录，其余键写入 discovery_keys。"""
    scope = tuple(payload['scope'])
    at = payload.get('at') or now()
    ensure_tables(db)
    page = payload['page']
    label = page.get('label')
    if isinstance(label, dict) and isinstance(label.get('query'), str):
        db.execute('INSERT INTO discovery_terms VALUES (?,?,?,?,?,?,?) ON CONFLICT(chat,search,term)'
                   ' DO UPDATE SET query=excluded.query,fromYear=excluded.fromYear,toYear=excluded.toYear,at=excluded.at',
                   (*scope, page['term'], label['query'][:300], label.get('fromYear'), label.get('toYear'), at))
    previous = db.execute('SELECT candidates,inLibrary,repeated FROM discovery_rounds'
                          ' WHERE chat=? AND search=? AND term=? AND source=? AND page=?',
                          (*scope, page['term'], page['source'], page['page'])).fetchone()
    values = (page['scanned'], page['inLibrary'], page['repeated']) if previous is None else (
        max(previous[0], page['scanned']), page['inLibrary'], page['repeated'])
    db.execute('INSERT INTO discovery_rounds VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(chat,search,term,source,page)'
               ' DO UPDATE SET candidates=excluded.candidates,inLibrary=excluded.inLibrary,'
               'repeated=excluded.repeated,next=excluded.next,at=excluded.at',
               (*scope, page['term'], page['source'], page['page'], *values, page['next'], at))
    for item in payload['candidates']:
        identity = identity_of(item['keys'], item['value'])
        if not identity:
            continue
        row = {'identity': identity, 'source': page['source'], 'page': page['page'], **item['value']}
        db.execute('INSERT INTO discovery_pool VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(chat,search,identity)'
                   ' DO UPDATE SET candidate=excluded.candidate,source=excluded.source,page=excluded.page,'
                   'term=excluded.term',
                   (*scope, identity, page['source'], page['page'], page['term'],
                    json.dumps(row, ensure_ascii=False), None, at))
        db.executemany('INSERT OR IGNORE INTO discovery_keys VALUES (?,?,?,?)',
                       ((*scope, key, identity) for key in item['keys']))
    return saved_progress(db, scope)


def next_page(db, payload):
    """同一检索式下该来源下一个未查询的页，用于切换来源时接续。"""
    ensure_tables(db)
    used = {row[0] for row in db.execute('SELECT page FROM discovery_rounds'
                                         ' WHERE chat=? AND search=? AND term=? AND source=?',
                                         (*payload['scope'], payload['term'], payload['source']))}
    page = 1
    while page in used:
        page += 1
    return page


def judge(db, payload):
    """按 identity 写入判定；未命中的 identity 原样返回，由调用方提示核对。"""
    ensure_tables(db)
    at = payload.get('at') or now()
    scope = tuple(payload['scope'])
    updated, missing = 0, []
    for item in payload['items']:
        changed = db.execute('UPDATE discovery_pool SET judgment=?,at=? WHERE chat=? AND search=? AND identity=?',
                             (json.dumps(item['judgment'], ensure_ascii=False), at, *scope, item['identity'])).rowcount
        updated += changed
        if not changed:
            missing.append(item['identity'])
    return {'updated': updated, 'missing': missing, 'progress': saved_progress(db, scope)}


def export_pool(db, payload):
    """导出一篇一行的候选池，支持按判定过滤和分页。"""
    ensure_tables(db)
    scope = tuple(payload['scope'])
    verdict = payload.get('verdict')
    limit = payload.get('limit', 40)
    offset = payload.get('offset', 0)
    where, args = 'chat=? AND search=?', list(scope)
    if verdict == 'unjudged':
        where += ' AND judgment IS NULL'
    elif verdict:
        where += ' AND judgment IS NOT NULL AND json_extract(judgment,\'$.verdict\')=?'
        args.append(verdict)
    total = db.execute(f'SELECT COUNT(*) FROM discovery_pool WHERE {where}', args).fetchone()[0]
    rows = db.execute(f'SELECT candidate,judgment,at FROM discovery_pool WHERE {where}'
                      ' ORDER BY rowid LIMIT ? OFFSET ?', (*args, limit, offset))
    candidates = [json.loads(row[0]) | {'judgment': json.loads(row[1]) if row[1] else None, 'at': row[2]}
                  for row in rows]
    return {'progress': saved_progress(db, scope), 'total': total, 'returned': len(candidates),
            'candidates': candidates}
