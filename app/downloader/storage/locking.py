"""文献库共享写锁，供数据库事务和涉及多个文件的库操作使用。"""
from contextlib import contextmanager

from common import CliError, LockTimeout, lock, meta

LOCK_TIMEOUT = 20


@contextmanager
def library_lock(root, timeout=LOCK_TIMEOUT):
    try:
        with lock(meta(root) / 'library.write.lock', timeout=timeout):
            yield
    except LockTimeout as exc:
        raise CliError(str(exc), 5) from exc
