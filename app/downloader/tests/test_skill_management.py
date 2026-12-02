import hashlib
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from common import CliError
from library.skills import manage
from storage.locking import library_lock


class SkillManagementTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        (self.root / 'README.md').touch()
        self.meta = self.root / '.zhiyue'
        self.source = self.meta / 'skills' / 'custom'
        self.source.mkdir(parents=True)
        self.contents = b'---\nname: custom\ndescription: test\n---\n'
        (self.source / 'SKILL.md').write_bytes(self.contents)
        (self.source / 'attachment.txt').write_bytes(b'test attachment')
        self.revision = hashlib.sha256(self.contents).hexdigest()

    def test_cli_disable_enable_and_uninstall_preserve_files(self):
        script = Path(__file__).resolve().parents[1] / 'run.py'
        result = subprocess.run([sys.executable, str(script), '--root', str(self.root), 'manage-skill',
                                 '--action', 'disable', '--directory', 'custom', '--revision', self.revision],
                                capture_output=True, check=True, encoding='utf-8')
        self.assertIn('.zhiyue/skills-disabled/custom', result.stdout)
        self.assertFalse(self.source.exists())
        self.assertEqual(manage(self.root, 'enable', 'custom', self.revision)['path'], '.zhiyue/skills/custom')
        manage(self.root, 'disable', 'custom', self.revision)
        trashed = self.root / manage(self.root, 'uninstall', 'custom', self.revision)['path']
        self.assertEqual(trashed.parents[1], self.meta / 'trash' / 'skills')
        self.assertEqual((trashed / 'SKILL.md').read_bytes(), self.contents)
        self.assertEqual((trashed / 'attachment.txt').read_bytes(), b'test attachment')
        trashed.rename(self.source)
        self.assertTrue((self.source / 'attachment.txt').is_file())

    def test_rejects_conflicts_and_preserves_source(self):
        with self.assertRaisesRegex(CliError, '路径无效'):
            manage(self.root, 'disable', '../custom', self.revision)
        with self.assertRaisesRegex(CliError, '随包技能'):
            manage(self.root, 'disable', 'paper-reading', self.revision)
        with self.assertRaisesRegex(CliError, '已变更'):
            manage(self.root, 'disable', 'custom', '0' * 64)
        (self.meta / 'skills-disabled' / 'custom').mkdir(parents=True)
        with self.assertRaisesRegex(CliError, '同名'):
            manage(self.root, 'disable', 'custom', self.revision)
        with library_lock(self.root):
            with self.assertRaisesRegex(CliError, '正在写入'):
                manage(self.root, 'disable', 'custom', self.revision, timeout=0)
        self.assertEqual((self.source / 'SKILL.md').read_bytes(), self.contents)

    def test_rejects_linked_state_directory(self):
        target = self.root / 'other'
        target.mkdir()
        linked = self.meta / 'skills-disabled'
        if os.name == 'nt':
            result = subprocess.run(['cmd', '/c', 'mklink', '/J', str(linked), str(target)], capture_output=True)
            self.assertEqual(result.returncode, 0, result.stderr)
        else:
            linked.symlink_to(target, target_is_directory=True)
        with self.assertRaisesRegex(CliError, '普通文件或目录'):
            manage(self.root, 'disable', 'custom', self.revision)
        self.assertTrue(self.source.is_dir())
        self.assertFalse(list(target.iterdir()))

    def test_failed_uninstall_releases_reserved_directory(self):
        with patch.object(Path, 'rename', side_effect=OSError('模拟移动失败')):
            with self.assertRaisesRegex(CliError, '无法移动'):
                manage(self.root, 'uninstall', 'custom', self.revision)
        self.assertTrue(self.source.is_dir())
        self.assertFalse(list((self.meta / 'trash' / 'skills').iterdir()))
