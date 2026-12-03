"""每库解析缓存。缓存包只包含校验清单、清洗后的 Markdown 和该文稿的插图。"""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sys
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'downloader'))
from storage.locking import library_lock

LIMIT = 2 * 1024**3
MEMBER = re.compile(r'source\.md|images/[a-zA-Z0-9._-]{1,180}\.(?:png|jpg|jpeg|gif|webp)', re.I)


def file_hash(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def parser_key(source_hash, mineru):
    executable = Path(mineru).resolve(strict=True)
    files = [executable, Path(__file__).with_name('parse_pdf_mineru.py'), Path(__file__).with_name('numeric_tables.py')]
    prefix = executable.parent.parent
    for site in [prefix / 'Lib/site-packages', *prefix.glob('lib/python*/site-packages')]:
        for pattern in ('mineru*.dist-info/RECORD', 'docvortex*.dist-info/RECORD'):
            files.extend(sorted(site.glob(pattern)))
    signature = [source_hash, 'markdown/all/local-v1', str(executable), *(file_hash(p) for p in files)]
    return hashlib.sha256(json.dumps(signature).encode()).hexdigest()


def cache_folder(root):
    folder = root / '.zhiyue/data/translation-cache/parsed'
    if folder.resolve() != folder:
        raise ValueError('解析缓存路径不能包含链接。')
    folder.mkdir(parents=True, exist_ok=True)
    return folder


def restore(root, work, key):
    # 在锁内为当前任务取得自己的文件引用。淘汰原条目不影响已开始的校验和解包。
    local = work / 'cached.zip'
    with library_lock(root):
        entry = cache_folder(root) / (key + '.zip')
        if entry.resolve() != entry or not entry.is_file():
            return None
        try:
            os.link(entry, local)
        except OSError:
            return None
        os.utime(entry, None)
    parsed = work / 'parsed'
    try:
        with zipfile.ZipFile(local) as archive:
            infos = archive.infolist()
            names = {info.filename for info in infos}
            if (len(names) != len(infos) or 'source.md' not in names or 'manifest.json' not in names or
                    sum(info.file_size for info in infos) > LIMIT or archive.getinfo('manifest.json').file_size > 4_000_000):
                return None
            manifest = json.loads(archive.read('manifest.json'))
            if (not isinstance(manifest, dict) or manifest.get('key') != key or
                    not isinstance(manifest.get('files'), dict) or set(manifest['files']) != names - {'manifest.json'}):
                return None
            (parsed / 'images').mkdir(parents=True)
            for name, digest in manifest['files'].items():
                if not MEMBER.fullmatch(name):
                    raise ValueError('缓存文件名无效')
                target = parsed / name
                with archive.open(name) as source, target.open('xb') as dest:
                    shutil.copyfileobj(source, dest)
                if file_hash(target) != digest:
                    raise ValueError('缓存校验失败')
            return len(manifest['files']) - 1
    except (ValueError, zipfile.BadZipFile, EOFError, KeyError, RuntimeError, NotImplementedError):
        if parsed.exists():
            shutil.rmtree(parsed)
        return None
    finally:
        local.unlink(missing_ok=True)


def publish(root, work, key, limit=LIMIT):
    parsed = work / 'parsed'
    files = [parsed / 'source.md', *sorted((parsed / 'images').iterdir())]
    if sum(p.stat().st_size for p in files) > limit:
        return
    stage = work / 'parsed-cache.zip'
    manifest = {}
    with zipfile.ZipFile(stage, 'w', compression=zipfile.ZIP_STORED) as archive:
        for p in files:
            name = p.relative_to(parsed).as_posix()
            if p.resolve(strict=True) != p or not p.is_file() or not MEMBER.fullmatch(name):
                raise ValueError('无法缓存不安全的解析文件。')
            manifest[name] = file_hash(p)
            archive.write(p, name)
        archive.writestr('manifest.json', json.dumps({'key': key, 'files': manifest}))
    if stage.stat().st_size > limit:
        return
    with library_lock(root):
        folder = cache_folder(root)
        target = folder / (key + '.zip')
        if target.resolve() != target:
            raise ValueError('解析缓存不能是链接。')
        os.replace(stage, target)
        entries = [p for p in folder.glob('*.zip') if p.resolve() == p and p.is_file()]
        sizes = {p: p.stat().st_size for p in entries}
        total = sum(sizes.values())
        for old in sorted(entries, key=lambda p: p.stat().st_mtime_ns):
            if total <= limit:
                break
            old.unlink()
            total -= sizes[old]
