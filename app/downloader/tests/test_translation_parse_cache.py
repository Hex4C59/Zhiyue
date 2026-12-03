"""在隔离库验证解析复用、校验失效和容量限制。"""
from pathlib import Path
import shutil
import sys
import tempfile
from types import SimpleNamespace
from unittest.mock import patch
import unittest
from concurrent.futures import ThreadPoolExecutor

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'workbench/python'))
import parse_pdf_mineru as parser
import translation_parse_cache as cache


class ParseCacheTests(unittest.TestCase):
    def test_reuse_corruption_and_eviction(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            work = root / '.zhiyue/tmp/translate-a'
            images = work / 'parsed/images'
            images.mkdir(parents=True)
            (images / 'figure.png').write_bytes(b'image')
            (work / 'parsed/source.md').write_text('Paragraph', encoding='utf8')
            key = 'a' * 64
            cache.publish(root, work, key)
            folder = cache.cache_folder(root)
            size = (folder / (key + '.zip')).stat().st_size
            def checkout(i):
                dest = work.parent / f'translate-{i}'
                dest.mkdir()
                self.assertEqual(cache.restore(root, dest, key), 1)
                self.assertEqual((dest / 'parsed/images/figure.png').read_bytes(), b'image')
            with ThreadPoolExecutor(2) as pool:
                list(pool.map(checkout, range(2)))
            cache.publish(root, work, 'b' * 64, size + 1)
            self.assertFalse((folder / (key + '.zip')).exists())
            self.assertEqual((work.parent / 'translate-1/parsed/source.md').read_text(), 'Paragraph')
            path = folder / ('b' * 64 + '.zip')
            path.write_bytes(b'broken')
            shutil.rmtree(work / 'parsed')
            self.assertIsNone(cache.restore(root, work, 'b' * 64))
            self.assertIsNone(cache.restore(root / 'other', work, key))

    def test_parser_entry_reuses_checked_markdown_and_images(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            source = root / 'paper.pdf'
            source.write_bytes(b'example PDF')
            mineru = root / 'mineru-kit'
            mineru.write_bytes(b'fixture')
            def parse(cmd, **kwargs):
                out = Path(cmd[cmd.index('--output') + 1])
                (out / 'image.png').write_bytes(b'example image')
                (out / 'paper.md').write_text('Paragraph.\n\n![](image.png)', encoding='utf8')
                return SimpleNamespace(returncode=0)
            with patch.object(parser.subprocess, 'run', side_effect=parse) as run, patch.object(parser, 'send'):
                for idx in range(2):
                    work = root / f'.zhiyue/tmp/translate-{idx}'
                    work.mkdir(parents=True)
                    parser.parse_pdf(SimpleNamespace(root=root, work=work, source=source,
                                                    source_hash=cache.file_hash(source), mineru=mineru))
                    self.assertEqual((work / 'parsed/images/image.png').read_bytes(), b'example image')
                    self.assertIn('![](images/image.png)', (work / 'parsed/source.md').read_text())
                self.assertEqual(run.call_count, 1)

    def test_parser_fingerprint_changes_with_binary_and_source(self):
        with tempfile.TemporaryDirectory() as tmp:
            binary = Path(tmp) / 'mineru-kit'
            binary.write_bytes(b'old')
            key = cache.parser_key('first', binary)
            self.assertNotEqual(cache.parser_key('next', binary), key)
            binary.write_bytes(b'new')
            self.assertNotEqual(cache.parser_key('first', binary), key)
