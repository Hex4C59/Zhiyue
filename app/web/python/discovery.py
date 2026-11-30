"""核对当前库归档身份，并保存一次在线检索已返回的候选标识。"""
from collections import defaultdict
import json
import re
import unicodedata

from xml.etree import ElementTree
from arxiv_identity import arxiv_identity
from common import normalize_doi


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
        if not re.fullmatch(r'\d{4}-\d\d-\d\d', submitted) or not field('title', 700):
            continue
        candidates.append(dict(title=field('title', 700), abstract=field('summary', 3000), arxivId=ident,
                               version=version, doi=normalize_doi(entry.findtext('{http://arxiv.org/schemas/atom}doi')),
                               submitted=submitted, year=int(submitted[:4]), url='https://arxiv.org/abs/' + ident + version,
                               authors=[a.text.strip()[:140] for a in entry.findall(atom+'author/'+atom+'name') if a.text][:8],
                               venue='arXiv', type='preprint', categories=[c.get('term') for c in entry.findall(atom+'category')]))
    return dict(total=int(total), scanned=len(entries), candidates=candidates)


def normalized(value):
    return ''.join(c for c in unicodedata.normalize('NFKC', str(value or '')).casefold() if c.isalnum())


def bibliography(paper):
    authors = paper.get('authors') or []
    if isinstance(authors, str):
        authors = re.split('[;；]', authors)
    first = str(authors[0]).strip() if isinstance(authors, list) and authors else ''
    family = first.partition(',')[0] if ',' in first else (first.split() or [''])[-1]
    year = str(paper.get('year', ''))
    return normalized(paper.get('title')), normalized(family), year if re.fullmatch(r'\d{4}', year) else ''


def filter_candidates(db, payload):
    owned_arxiv = set()
    owned_dois = set()
    titles = defaultdict(set)
    for row in db.execute('SELECT details FROM catalog_papers UNION ALL SELECT details FROM catalog_versions'):
        paper = json.loads(row[0])
        doi = normalize_doi(paper.get('doi'))
        for value in (doi, paper.get('arxiv_id'), paper.get('source_url')):
            ident, _ = arxiv_identity(value)
            if ident:
                owned_arxiv.add(ident)
        if doi:
            owned_dois.add(doi)
        title, author, year = bibliography(paper)
        if title:
            titles[title].add((author, year))

    db.execute('''CREATE TABLE IF NOT EXISTS discovery_seen (
        chat TEXT, search TEXT, identity TEXT, origin TEXT, PRIMARY KEY(chat,search,identity))''')
    scope = (payload['chatId'], payload['searchId'])
    counts = {'inLibrary': 0, 'uncertain': 0, 'repeated': 0, 'indices': []}
    page_seen = set()
    for i, paper in enumerate(payload['identities']):
        title, author, year = bibliography(paper)
        doi = normalize_doi(paper.get('doi'))
        ident = arxiv_identity(paper['url'])[0] or arxiv_identity(doi)[0]
        if ident in owned_arxiv or doi in owned_dois or (author and year and (author, year) in titles.get(title, ())):
            counts['inLibrary'] += 1
            continue
        if title in titles:
            # 同题名但作者或年份不足，避免把可能已有的版本计入新增结果。
            counts['uncertain'] += 1
            continue
        keys = [paper['url']]
        if paper.get('scholarCluster'):
            keys.append('scholar:' + paper['scholarCluster'])
        if ident:
            keys.append('arxiv:' + ident)
        if doi:
            keys.append('doi:' + doi)
        if title and author and year:
            keys.append('bib:' + json.dumps([title, author, year], ensure_ascii=False))
        # 重跑同一来源和查询页可取回结果，其他页和检索式共享去重范围。
        previous = db.execute('SELECT origin FROM discovery_seen WHERE chat=? AND search=? AND identity IN (' +
                              ','.join('?' for _ in keys) + ')', (*scope, *keys)).fetchall()
        origin = next((row[0] for row in previous if row[0] != payload['pageKey']), payload['pageKey'])
        db.executemany('INSERT OR IGNORE INTO discovery_seen VALUES (?,?,?,?)', ((*scope, k, origin) for k in keys))
        if origin != payload['pageKey'] or page_seen.intersection(keys):
            counts['repeated'] += 1
        else:
            counts['indices'].append(i)
        page_seen.update(keys)
    return counts
