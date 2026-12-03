"""入口自举：桌面版随包的 embeddable Python 不会把脚本目录加入 sys.path。"""
from __future__ import annotations
import json
import subprocess,sys,tempfile,unittest
from pathlib import Path

ENTRY=Path(__file__).resolve().parents[1]/'run.py'

def run_entry(*args):
 # -I 隐含 -P 与 -E：sys.path 不含脚本目录，与 python313._pth 接管后的随包解释器一致。
 return subprocess.run([sys.executable,'-I',str(ENTRY),*args],capture_output=True)

class EntryTests(unittest.TestCase):
 def test_startup_imports_sibling_modules_in_isolated_mode(self):
  result=run_entry('--help')
  self.assertEqual(result.returncode,0,result.stderr.decode('utf-8','replace')[-2000:])
  text=result.stdout.decode('utf-8')
  self.assertIn('download',text)
  self.assertIn('论文清单',text)

 def test_迁移入口在隔离模式从外部目录执行备份(self):
  with tempfile.TemporaryDirectory() as tmp:
   folder = Path(tmp)
   root, backup = folder / 'library', folder / 'backup'
   root.mkdir()
   command = [sys.executable, '-I', '-X', 'utf8', str(ENTRY.with_name('migrate_library.py')),
              'backup', '--root', str(root), '--backup', str(backup)]
   result = subprocess.run(command, cwd=folder, capture_output=True, encoding='utf-8')
   self.assertEqual(result.returncode, 0, result.stderr)
   manifest = json.loads((backup / 'manifest.json').read_text('utf-8'))
   package = json.loads((ENTRY.parents[1] / 'workbench/package.json').read_text('utf-8'))
   self.assertEqual(manifest['programVersion'], package['version'])

 def test_isolated_entry_reports_library_errors_through_cli(self):
  with tempfile.TemporaryDirectory() as tmp:
   result=run_entry('--root',tmp,'status')
  self.assertEqual(result.returncode,2)
  self.assertIn('错误：指定目录缺少README.md',result.stderr.decode('utf-8'))
