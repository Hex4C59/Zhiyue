"""使用已运行的桌面服务和源码中的只读入口核对逐页实物、读者选用的版本及历史。"""
import json
from contextlib import closing
from datetime import datetime
from http.client import HTTPConnection
from pathlib import Path
from urllib.parse import urlencode, urlsplit

from scripts import repair_translations as repair
import diagnostics_store
from storage import database


def get(conn, route):
    conn.request('GET', route)
    with conn.getresponse() as response:
        repair.require(response.status == 200, f'GET {route} 返回 {response.status}')
        return response.read()


def http_version(conn, paper, key, result, hashes):
    base = f'/api/papers/{paper}/translation/'
    query = '?' + urlencode({'key': key})
    md_route, file_route = base + 'markdown' + query, base + 'file' + query
    value = json.loads(get(conn, md_route))
    file_hash = repair.digest(get(conn, file_route))
    repair.require(value['key'] == key and value['result'] == result and
                   repair.digest(value['text'].encode()) == file_hash == hashes['zh.md'], f'{paper}/{key} 读取不符')
    assets = {}
    for relative, expected in hashes.items():
        if relative.startswith('images/') and expected is not None:
            name = relative.removeprefix('images/')
            route = base + 'asset?' + urlencode({'key': key, 'file': name})
            assets[name] = repair.digest(get(conn, route))
            repair.require(assets[name] == expected, f'{paper}/{key} 在线图片与磁盘不符 {name}')
    repair.require(len(assets) == result['images'], f'{paper}/{key} 图片数与清单不符')
    return dict(markdown=md_route, file=file_route, markdownStatus=200, fileStatus=200, sha256=file_hash,
                assetCount=len(assets), assetSha256=assets)


def database_read(versions):
    root = versions[0].root
    rows = {}
    with database.reader(root) as db:
        database.check(db)
        for v in versions:
            pair = f'{v.paper}/{v.key}'
            jobs = [dict(row) for row in db.execute("SELECT * FROM translation_jobs WHERE paperId=? AND key=? "
                                                    "AND status='completed' ORDER BY id", (v.paper, v.key))]
            omitted = db.execute('SELECT 1 FROM translation_omitted_results WHERE paperId=? AND key=?',
                                 (v.paper, v.key)).fetchone() is not None
            repair.require(jobs or omitted, f'{pair} 缺少完成记录或删除标记')
            expected = repair.history.recovered_job(v.paper, v.legacy)
            for job in jobs:
                if job['id'] == expected['id']:
                    repair.require(all(job[k] == val for k, val in expected.items()), f'{pair} 回填内容不符')
            diagnostic = db.execute('SELECT 1 FROM translation_diagnostics WHERE path=?', (pair,)).fetchone()
            repair.require(diagnostic is None, f'{pair} 尚有失效诊断')
            rows[pair] = dict(completed=jobs, omitted=omitted)
    diagnostics = diagnostics_store.read(root)
    for item in diagnostics:
        if item['source'] == 'translation' and item['id'].startswith('backfill:'):
            repair.require(not any(v.key in item['message'] for v in versions), '诊断读取仍包含已修复的译本')
    return dict(integrityCheck='ok', foreignKeyCheck=[], history=rows, diagnosticsReadAt=repair.now(),
                diagnosticIds=[item['id'] for item in diagnostics])


def verify(baseline, url):
    versions = repair.load_versions(baseline)
    root, work = versions[0].root, versions[0].work
    publication = json.loads((work / 'translation-publication.json').read_bytes())
    repair.require(publication['baselineSha256'] == repair.sha256(baseline), '发布记录与基线不符')
    before = publication['before']
    after = repair.inventory(versions)
    for pair, old in before['others'].items():
        repair.require(after['others'].get(pair) == old, f'{pair} 其他已有版本的文件或历史已变化')
    address = urlsplit(url)
    repair.require(address.scheme == 'http' and address.hostname in ('127.0.0.1', 'localhost') and
                   address.port and address.path in ('', '/'), '请指定已运行的桌面服务本机地址')
    database = database_read(versions)
    migrated, newer, latest = [], {}, {}
    with closing(HTTPConnection(address.hostname, address.port, timeout=20)) as conn:
        actual_root = Path(json.loads(get(conn, '/api/status'))['root']).resolve(strict=True)
        repair.require(actual_root == root, '在线服务的文献库与基线不符')
        snapshot = json.loads(get(conn, '/api/translations'))
        visible = [j['id'] for j in snapshot['jobs'] if (j['paperId'], j.get('key')) in repair.TARGETS]
        for v in versions:
            repair.require(repair.state(v) == 'published', f'{v.key} 尚未发布')
            hashes, pages = repair.prepare(v, v.final, writing=False)
            result = repair.history.read_product(v.final)
            api = http_version(conn, v.paper, v.key, result, hashes)
            migrated.append(dict(paperId=v.paper, key=v.key, source=v.source, legacyHashes=v.old_hashes,
                                 original=v.original.relative_to(work).as_posix(),
                                 backup=v.backup.relative_to(work).as_posix(),
                                 manifestSha256=hashes['result.json'], result=result, api=api, pages=pages))
        for pair, item in after['others'].items():
            paper, key = pair.split('/')
            api = http_version(conn, paper, key, item['result'], item['hashes'])
            newer[pair] = dict(api=api, result=item['result'], hashes=item['hashes'], omitted=item['omitted'],
                               comparedWithBefore=pair in before['others'])
        for paper in sorted({v.paper for v in versions}):
            status = json.loads(get(conn, f'/api/papers/{paper}/translation'))
            source = next(v.legacy['sourceHash'] for v in versions if v.paper == paper)
            candidates = [r['result'] for r in migrated if r['paperId'] == paper]
            candidates += [r['result'] for pair, r in newer.items() if pair.startswith(paper + '/')]
            current = max((r for r in candidates if r['sourceHash'] == source),
                          key=lambda r: (datetime.fromisoformat(r['completedAt']), r['key']))
            repair.require(status['result'] == current, f'{paper} 默认读取的最新版本不符')
            latest[paper] = current['key']
    report = dict(verified=True, verifiedAt=repair.now(), root=str(root), serviceUrl=url,
                  renderer=f'pypdfium2 {repair.pdfium.PYPDFIUM_INFO}, PDFium {repair.pdfium.PDFIUM_INFO}',
                  dpi=repair.DPI, pixelMode='RGB', baselineSha256=publication['baselineSha256'],
                  firstPublication=publication['first'], replay=publication['replay'],
                  beforeCounts=before['jobCounts'], afterCounts=after['jobCounts'],
                  interruptedBefore=before['interrupted'], interruptedAfter=after['interrupted'],
                  database=database, liveQueueTargetJobIds=visible, migrated=migrated, newer=newer, latest=latest)
    path = work / 'translation-verification.json'
    repair.save(path, report)
    return path
