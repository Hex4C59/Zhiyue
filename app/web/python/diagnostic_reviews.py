"""只在原诊断、实际批次记录和复验文件相互匹配时展示复验结论。"""
import hashlib
import json
from pathlib import Path
from urllib.parse import urlsplit

from common import sha256


def fingerprint(value):
    raw = json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode()
    return hashlib.sha256(raw).hexdigest()


def fault_fingerprint(db, entry):
    if entry['id'].startswith('job:'):
        row = db.execute('SELECT details FROM download_jobs WHERE id=?', (entry['id'][4:],)).fetchone()
        job = json.loads(row[0]) if row else {}
        return fingerprint([entry, job.get('error'), job.get('log')])
    return fingerprint(entry)


def ordinary_file(base, relative):
    path = base / relative
    if not path.is_relative_to(base) or path.resolve(strict=True) != path or not path.is_file():
        raise ValueError('复验依据的文件路径无效')
    return path


def item_record(db, batch, item):
    row = db.execute('SELECT details FROM download_items WHERE batch_id=? AND id=?', (batch, item)).fetchone()
    return json.loads(row[0]) if row else {}


def job_review(root, db, key, batch, proof):
    row = db.execute("SELECT batch FROM download_jobs WHERE id=? AND status='failed'", (key,)).fetchone()
    if not row or row[0] != batch:
        return None
    action = 'ieee' if proof.get('event') == 'ieee_submitted' else 'download'
    steps = [json.loads(r[0]) for r in db.execute('SELECT details FROM download_steps WHERE job_id=?', (key,))]
    if not any(s.get('action') == action and s.get('status') == 'failed' for s in steps):
        return None
    if action == 'ieee':
        state = db.execute('SELECT details FROM download_batches WHERE id=?', (batch,)).fetchone()
        if state and proof.get('brokerId') and proof.get('queueHash') and proof in json.loads(state[0]).get('events', []):
            return 'verified', f"InstSci 已受理 {proof['pending']} 篇，回执 {proof['brokerId']}。"
        return None
    if proof.get('batch') != batch or not proof.get('completedAt'):
        return None
    item = item_record(db, batch, proof['item'])
    begin, end = proof['before'], proof['after']
    attempts = item.get('attempts', [])
    if not (isinstance(begin, int) and isinstance(end, int) and 0 <= begin <= end <= len(attempts)):
        return None
    segment = attempts[begin:end]
    if fingerprint(segment) != proof['attemptHash']:
        return None
    lanes = [urlsplit(a.get('url', '')) for a in segment if 'http_status' in a]
    if not any(u.scheme == 'https' and u.hostname == 'ieeexplore.ieee.org' for u in lanes):
        if not proof.get('localReuse') or item.get('literature_id') != proof['localReuse']:
            return None
    states = {'archived': '已归档', 'verified': '已获得可核验 PDF', 'retry_later': '渠道稍后重试',
              'needs_access': '等待机构访问', 'needs_review': '需要核对文件身份', 'failed': '未取得 PDF'}
    if item.get('status') == 'archived' and item.get('literature_id') and item.get('file'):
        pdf = ordinary_file(root / 'papers', Path(item['file']).relative_to('papers'))
        if sha256(pdf) == item.get('sha256'):
            return 'verified', f"{batch} / {proof['item']} 已越过 HTTPS 断点，归档为 {item['literature_id']}。"
    status = states.get(proof.get('status'))
    if status:
        return 'verified', f"{batch} / {proof['item']} 已越过原下载断点。复跑时条目状态为「{status}」。"
    return None


def pdf_review(root, db, key, proof):
    evidence = proof['evidence']
    batch, item = evidence['batch_id'], evidence['item_id']
    if key != f'item:{batch}:{item}:parser_warnings':
        return None
    current = item_record(db, batch, item)
    check = current.get('validation', {})
    if (current.get('status') != 'archived' or current.get('sha256') != proof['sha256'] or
            check.get('parser_warnings') != proof['warning'] or current.get('pages') != proof['pages']):
        return None
    file = Path(current['file']).relative_to('papers')
    if sha256(ordinary_file(root / 'papers', file)) != proof['sha256']:
        return None
    count = proof['pages']
    if proof['verified'] is True and proof['status'] == 'verified':
        groups_match = evidence['forms'] and all(not f['differences'] for f in evidence['forms'])
        renderers = evidence['renderers']
        if not groups_match or len(renderers) < 2:
            return None
        for renderer in renderers.values():
            comparisons = renderer['comparisons']
            for name in ('keep_direct', 'keep_indirect'):
                result = comparisons[name]
                if result['match'] is not True or result['page_counts'] != [count, count]:
                    return None
        return 'verified', f'重复透明组的语义与全部 {count} 页的文字、尺寸及两种渲染结果均一致。'
    if proof['verified'] is False and proof['status'] == 'pending':
        pages = sorted({p for form in evidence['forms'] if form['differences'] for p in form['page_resource_references']})
        text = '、'.join(map(str, pages))
        return 'pending', f'已核对 {count} 页。第 {text} 页的透明组取值影响渲染，等待出版方修正版。'
    return None


def detail(root, db, entry, record):
    if fault_fingerprint(db, entry) != record['fingerprint']:
        return None
    try:
        rel = Path(record['evidence'])
        if rel.is_absolute() or len(rel.parts) != 3 or rel.parts[1] not in ('复验', 'ieee'):
            return None
        file = ordinary_file(root / '.zhiyue/batches', rel)
        if file.stat().st_size > 1024 * 1024:
            return None
        data = file.read_bytes()
        if hashlib.sha256(data).hexdigest() != record['digest']:
            return None
        proof = json.loads(data)
        key = entry['id']
        if key.startswith('job:'):
            result = job_review(root, db, key[4:], rel.parts[0], proof)
        elif key.startswith('item:'):
            result = pdf_review(root, db, key, proof)
        else:
            return None
        if result:
            return dict(state=result[0], summary=result[1], checkedAt=record['checkedAt'], evidence=rel.as_posix())
    except (OSError, ValueError, KeyError, IndexError, TypeError):
        return None
    return None


def apply(root, db, rows):
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='diagnostic_reviews' AND type='table'").fetchone():
        return
    by_id = {row['id']: row for row in db.execute('SELECT * FROM diagnostic_reviews')}
    for entry in rows:
        if (record := by_id.get(entry['id'])) and (review := detail(root, db, entry, record)):
            entry['review'] = review


def register(root, db, entry, original_digest, checked_at, evidence, digest):
    # 调用者持有批次锁和库写事务。旧故障、实物或复验回执变化时拒绝关联。
    row = dict(id=entry['id'], fingerprint=original_digest, checkedAt=checked_at, evidence=evidence, digest=digest)
    if not detail(root, db, entry, row):
        raise ValueError(f"当前证据与诊断不匹配：{entry['id']}")
    db.execute('''CREATE TABLE IF NOT EXISTS diagnostic_reviews (id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,
                  checkedAt TEXT NOT NULL,evidence TEXT NOT NULL,digest TEXT NOT NULL)''')
    db.execute('''INSERT INTO diagnostic_reviews VALUES (:id,:fingerprint,:checkedAt,:evidence,:digest)
                  ON CONFLICT(id) DO UPDATE SET fingerprint=excluded.fingerprint, checkedAt=excluded.checkedAt,
                  evidence=excluded.evidence,digest=excluded.digest''', row)
