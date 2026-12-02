from contextlib import closing
import json
from pathlib import Path
import shutil
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from common import lock
from storage import database, records
from storage.migration import backup, convert, inventory


class LibraryMigrationTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name).resolve()
        self.root = self.base / 'library'
        self.data = self.root / '.zhiyue/data'
        self.data.mkdir(parents=True)
        self.dest = self.base / 'backup'
        self.reading = self.data / 'reading.json'
        self.reading.write_text(json.dumps({'L001': {'readStatus': 'read', 'starred': True}}), encoding='utf8')

    def test_two_libraries_and_restore_from_backup(self):
        before = inventory(self.root)
        backup(self.root, self.dest)
        convert(self.root, self.dest)
        other = self.base / 'copy'
        convert(other, self.dest, rehearsal=True)
        with database.transaction(other) as db:
            records.state_patch(db, 'L001', {'starred': False})
        for root, expected in [(self.root, True), (other, False)]:
            with database.reader(root) as db:
                database.check(db)
                self.assertEqual(records.state_read(db)['L001'], {'readStatus': 'read', 'starred': expected})
        convert(self.root, self.dest)
        database.database_path(self.root).rename(self.base / 'converted.sqlite')
        shutil.copytree(self.dest / '.zhiyue', self.root / '.zhiyue', dirs_exist_ok=True)
        self.assertEqual(inventory(self.root), before)

    def test_检查路径期间事务提交可回收日志(self):
        target = self.data / 'library.sqlite'
        journal = self.data / 'library.sqlite-journal'
        with closing(sqlite3.connect(target)) as connection:
            connection.execute('CREATE TABLE counter(value INTEGER)')
            connection.execute('INSERT INTO counter VALUES (1)')
            self.assertTrue(journal.is_file())
            lstat = Path.lstat

            def commit_after_stat(path):
                info = lstat(path)
                if path == journal:
                    connection.commit()
                return info

            with patch.object(Path, 'lstat', commit_after_stat):
                self.assertEqual(database.database_path(self.root), target)
            self.assertFalse(journal.exists())
        journal.mkdir()
        with self.assertRaisesRegex(ValueError, '数据库路径类型无效'):
            database.database_path(self.root)

    def test_interruption_after_commit_resumes_cleanup(self):
        backup(self.root, self.dest)
        with patch.object(Path, 'unlink', side_effect=OSError('模拟提交后中断')):
            with self.assertRaisesRegex(OSError, '提交后中断'):
                convert(self.root, self.dest)
        self.assertTrue(self.reading.is_file())
        with database.reader(self.root) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM migration_sources').fetchone()[0], 1)
        convert(self.root, self.dest)
        self.assertFalse(self.reading.exists())
        with database.reader(self.root) as db:
            self.assertEqual(len(records.state_read(db)), 1)

    def test_faults_preserve_sources(self):
        backup(self.root, self.dest)
        self.reading.write_text('{}', encoding='utf8')
        with self.assertRaisesRegex(ValueError, 'reading.json'):
            convert(self.root, self.dest)
        self.assertTrue(self.reading.is_file())
        for content, error in [('[', '无法盘点'), ('[{"id":"same"},{"id":"same"}]', '重复编号')]:
            (self.data / 'jobs.json').write_text(content, encoding='utf8')
            with self.assertRaisesRegex(ValueError, error):
                inventory(self.root)

    def test_held_batch_lock_stops_conversion(self):
        backup(self.root, self.dest)
        with lock(self.root / '.zhiyue/batches/.test.lock'):
            with self.assertRaisesRegex(RuntimeError, '正在写入'):
                convert(self.root, self.dest)
        self.assertTrue(self.reading.exists())

    def test_prepared_journal_blocks_cutover(self):
        backup(self.root, self.dest)
        journal = self.root / '.zhiyue/tmp/sample/archive_backups/I0001_归档事务.json'
        journal.parent.mkdir(parents=True)
        journal.write_text('{"state":"prepared"}', encoding='utf8')
        with self.assertRaisesRegex(ValueError, 'repair'):
            convert(self.root, self.dest)
        self.assertTrue(self.reading.exists())

    def test_large_batch_updates_only_changed_rows(self):
        self.reading.unlink()
        entries = [{'item_id': str(i), 'status': 'pending', 'seq': i} for i in range(1500)]
        state = {'batch_id': 'large', 'entries': entries}
        with database.transaction(self.root) as db:
            records.batch_save(db, state)
            entries[400]['status'] = 'verified'
            before = db.total_changes
            records.batch_save(db, state)
            self.assertLessEqual(db.total_changes - before, 2)
            self.assertEqual(records.batch_read(db, 'large'), state)
            database.check(db)
