"""离线转换每库 SQLite。支持盘点、备份、转换及恢复中断清理。"""
import argparse
import json
from pathlib import Path
import sys

# 便携 Python 的 _pth 接管搜索路径，独立入口需显式加入下载器目录。
sys.path.insert(0, str(Path(__file__).resolve().parent))
from storage import database, migration
from storage.locking import library_lock


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('inventory', 'backup', 'rehearse', 'convert', 'verify'))
    parser.add_argument('--root', type=Path, required=True)
    parser.add_argument('--backup', type=Path)
    args = parser.parse_args()
    root = args.root.resolve()
    if args.action == 'inventory':
        return migration.inventory(root)
    if args.action == 'verify':
        with database.reader(root) as db:
            database.check(db)
            return {'version': database.VERSION, 'integrity_check': 'ok', 'foreign_key_check': []}
    if not args.backup:
        parser.error('需要 --backup')
    dest = args.backup.resolve()
    if args.action == 'backup':
        with library_lock(root):
            return migration.backup(root, dest)
    return migration.convert(root, dest, args.action == 'rehearse')


if __name__ == '__main__':
    print(json.dumps(main(), ensure_ascii=False))
