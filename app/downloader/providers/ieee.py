"""生成 IEEE 队列，用可信的本机 InstSci 启动器提交，并保存受理编号。"""
from pathlib import Path
import os
import re
import subprocess

from common import atomic_text, csv_text, load, now, rel, save, sha256
from providers.public import candidate_url


def launcher_path():
    configured = os.environ.get('LITERATURE_INSTSCI')
    path = Path(configured) if configured else Path(__file__).resolve().parents[3] / 'tools/启动InstSci.ps1'
    if path.is_absolute() and path.suffix.lower() == '.ps1' and path.is_file():
        return path.resolve()
    return None


def prepare(root, batchdir, state, entries, submit=False):
    out = Path(batchdir) / 'ieee'
    out.mkdir(exist_ok=True)
    queue = out / '待下载.csv'
    rows = []
    for item in entries:
        if not item.get('doi', '').startswith('10.1109/') or item['status'] in ('archived', 'verified'):
            continue
        authors = item.get('authors') or item.get('metadata', {}).get('authors') or []
        if isinstance(authors, list):
            authors = '; '.join(str(a.get('family') or a.get('name') or '') if isinstance(a, dict) else str(a)
                                for a in authors)
        try:
            url = candidate_url(item.get('metadata', {}).get('landing_page'))
        except ValueError:
            url = candidate_url('https://doi.org/' + item['doi'])
        rows.append(dict(doi=item['doi'], title=item['title'], url=url, authors=authors,
                         group=state['batch_id'], source_number=str(item.get('seq', ''))))
    atomic_text(queue, csv_text(rows, ['doi', 'title', 'url', 'authors', 'group', 'source_number']), True)
    if not rows:
        return {'pending': 0, 'submitted': False}
    output = Path(root) / '.zhiyue/tmp' / state['batch_id'] / 'instsci'
    info = dict(pending=len(rows), submitted=False, queue=rel(root, queue), output=rel(root, output))
    atomic_text(out / '运行说明.md', '# IEEE 串行下载队列\n\n请在本机浏览器完成机构认证。\n\n'
                f'任务目录 `{info["output"]}`。取得 PDF 后使用 collect 核验并关联原条目。\n')
    if not submit:
        return info
    launcher = launcher_path()
    if not launcher:
        raise ValueError('找不到 InstSci 启动器，请将 LITERATURE_INSTSCI 设为本机启动脚本的绝对路径。')
    command = ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', str(launcher), 'papers',
               str(queue), '--publisher', 'ieee', '--output', str(output), '--concurrency', '1', '--no-retry',
               '--detach', '--broker-ttl', '86400']
    env = dict(os.environ, INSTSCI_BROWSER_NETWORK='direct', PYTHONUTF8='1', NO_COLOR='1')
    proc = subprocess.run(command, cwd=root, env=env, text=True, encoding='utf-8', errors='replace',
                          capture_output=True, timeout=90)
    if proc.returncode:
        raise RuntimeError(f'InstSci 提交失败，退出码 {proc.returncode}。请核对启动器与机构配置。')
    match = re.search(r'^Job submitted:\s*([\w-]+)\s*$', proc.stdout, re.M)
    if not match:
        raise RuntimeError('InstSci 未返回受理编号，请先核对本机任务记录再决定是否重试。')
    receipt = dict(at=now(), event='ieee_submitted', queue=info['queue'], queueHash=sha256(queue),
                   output=info['output'], brokerId=match[1], pending=len(rows))
    save(out / (match[1] + '.json'), receipt)
    state.setdefault('events', []).append(receipt)
    return {**info, 'submitted': True, 'brokerId': match[1]}
