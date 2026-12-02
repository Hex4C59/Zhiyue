"""在库写锁内移动自定义技能目录。"""
from __future__ import annotations

import os
import re
import stat
import uuid
from pathlib import Path

from common import CliError, DOWNLOADER_DIR, sha256
from storage.locking import library_lock
from .categories import plain_component

TEMPLATES = DOWNLOADER_DIR.parent / 'templates' / 'skills'
MAX_SKILL_FILE = 256 * 1024
ACTIONS = {'disable', 'enable', 'uninstall'}


def _ordinary(path, info, kind):
    # Windows 目录联接与其他重解析点也不能用于定位待移动的对象。
    if (not kind(info.st_mode) or
            getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT or
            path.resolve() != path):
        raise CliError('技能路径必须是库内的普通文件或目录。', 4)


def _folder(path, create=False):
    try:
        info = path.lstat()
    except FileNotFoundError:
        if not create:
            raise CliError('技能目录已移走或不存在，请刷新后核对。', 3) from None
        path.mkdir(exist_ok=True)
        info = path.lstat()
    _ordinary(path, info, stat.S_ISDIR)
    return path


def manage(root, action, directory, revision, *, timeout=None):
    directory = plain_component(directory)
    if (len(directory) > 255 or action not in ACTIONS or
            not isinstance(revision, str) or not re.fullmatch(r'[0-9a-f]{64}', revision)):
        raise CliError('技能管理参数无效。', 2)
    root = Path(root).resolve()
    meta = _folder(root / '.zhiyue')
    # 锁文件会以写入模式打开，先验证已有文件的类型。
    lock_path = meta / 'library.write.lock'
    try:
        _ordinary(lock_path, lock_path.lstat(), stat.S_ISREG)
    except FileNotFoundError:
        pass
    with library_lock(root, **({} if timeout is None else {'timeout': timeout})):
        _folder(meta)
        if any(entry.is_dir() and entry.name.casefold() == directory.casefold() for entry in TEMPLATES.iterdir()):
            raise CliError('随包技能不能停用或卸载。', 4)
        active = meta / 'skills'
        inactive = meta / 'skills-disabled'
        if action == 'uninstall':
            sources = []
            for state in (active, inactive):
                try:
                    state.lstat()
                except FileNotFoundError:
                    continue
                candidate = _folder(state) / directory
                try:
                    candidate.lstat()
                except FileNotFoundError:
                    continue
                sources.append(candidate)
            if not sources:
                raise CliError('技能目录已移走或不存在，请刷新后核对。', 3)
            if len(sources) > 1:
                raise CliError('启用区和停用区有同名目录，请刷新后核对。', 4)
            source = _folder(sources[0])
        else:
            source = _folder(_folder(active if action == 'disable' else inactive) / directory)
        descriptor = source / 'SKILL.md'
        try:
            info = descriptor.lstat()
            _ordinary(descriptor, info, stat.S_ISREG)
            if info.st_size > MAX_SKILL_FILE or sha256(descriptor) != revision:
                raise CliError('技能说明已变更，请刷新后核对。', 4)
        except FileNotFoundError as exc:
            raise CliError('技能说明已移走，请刷新后核对。', 3) from exc

        reserved = None
        moved = False
        if action == 'uninstall':
            trash = _folder(_folder(meta / 'trash', create=True) / 'skills', create=True)
            reserved = trash / uuid.uuid4().hex
            reserved.mkdir()
            target = reserved / directory
        else:
            target = _folder(inactive if action == 'disable' else active, create=True) / directory
        try:
            if os.path.lexists(target):
                raise CliError('目标位置已有同名技能目录，请刷新后核对。', 4)
            source.rename(target)
            moved = True
        except OSError as exc:
            raise CliError(f'无法移动技能目录，请刷新后核对：{exc.strerror or exc}', 4) from exc
        finally:
            if reserved is not None and not moved:
                reserved.rmdir()
        return {'action': action, 'path': target.relative_to(root).as_posix()}
