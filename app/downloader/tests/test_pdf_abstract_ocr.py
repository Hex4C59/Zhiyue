"""MinerU OCR 分支的测试：全部使用伪造的可执行文件，不加载真实模型。"""
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'workbench/python'))
import pdf_abstract as pdfa
ABSTRACT = ('Emotions are viewed as having evolved through their adaptive value in dealing with fundamental '
            'life-tasks. Each emotion has unique features: signal, physiology, and antecedent events. '
            'Each emotion also has characteristics in common with other emotions. These shared and unique '
            'characteristics are the product of our evolution, and distinguish emotions from other affective '
            'phenomena. The evidence for this view comes from cross-cultural studies of expression.')

# 写一个伪 mineru：把预设的 Markdown 写到 --output 指定目录。
FAKE = '''#!{python}
import sys, pathlib
args = sys.argv[1:]
out = pathlib.Path(args[args.index('--output') + 1])
out.mkdir(parents=True, exist_ok=True)
(out / 'paper.md').write_text({payload!r}, encoding='utf-8')
sys.exit({code})
'''


def fake_mineru(directory: Path, markdown: str, code: int = 0) -> Path:
    """Windows 不执行 shebang，所以写一个批处理外壳，转发参数给解释器。"""
    script = directory / 'mineru_impl.py'
    script.write_text(FAKE.format(python=sys.executable, payload=markdown, code=code), encoding='utf-8')
    launcher = directory / 'mineru-kit.cmd'
    launcher.write_text(f'@"{sys.executable}" "{script}" %*\r\n', encoding='utf-8')
    return launcher


class OcrTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.pdf = self.root / 'scan.pdf'
        self.pdf.write_bytes(b'%PDF-1.4 fake')
        self.work = self.root / 'work'
        self.work.mkdir()

    def tearDown(self):
        self.tmp.cleanup()

    def test_ocr_success_strips_markdown_and_returns_abstract(self):
        mineru = fake_mineru(self.root, f'# Title\n\n{ABSTRACT}\n\n## INTRODUCTION\nBody.\n')
        result = pdfa.extract_abstract_via_ocr(self.pdf, mineru, workdir=self.work)
        # 无 Abstract 标记时走首段兜底，但正文来自 OCR。
        self.assertEqual(result['status'], 'ok')
        self.assertIn('Emotions are viewed', result['abstract'])
        self.assertNotIn('#', result['abstract'])

    def test_ocr_uses_abstract_heading_when_present(self):
        mineru = fake_mineru(self.root, f'# Title\n\n## Abstract\n\n{ABSTRACT}\n\n## 1 Introduction\n')
        result = pdfa.extract_abstract_via_ocr(self.pdf, mineru, workdir=self.work)
        self.assertEqual(result['status'], 'ok')
        self.assertTrue(result['abstract'].startswith('Emotions are viewed'))

    def test_missing_executable_reports_unavailable(self):
        result = pdfa.extract_abstract_via_ocr(self.pdf, self.root / 'missing', workdir=self.work)
        self.assertEqual(result['status'], 'ocr-unavailable')

    def test_nonzero_exit_reports_failed(self):
        mineru = fake_mineru(self.root, ABSTRACT, code=1)
        self.assertEqual(pdfa.extract_abstract_via_ocr(self.pdf, mineru, workdir=self.work)['status'],
                         'ocr-failed')

    def test_timeout_reports_failed_and_cleans_output(self):
        script = self.root / 'slow_impl.py'
        script.write_text('import time\ntime.sleep(30)\n', encoding='utf-8')
        launcher = self.root / 'slow-mineru.cmd'
        launcher.write_text(f'@"{sys.executable}" "{script}" %*\r\n', encoding='utf-8')
        result = pdfa.extract_abstract_via_ocr(self.pdf, launcher, workdir=self.work, timeout=2)
        self.assertEqual(result['status'], 'ocr-failed')
        self.assertFalse((self.work / 'mineru-out').exists())

    def test_no_heading_markdown_still_returns_text_when_quality_passes(self):
        mineru = fake_mineru(self.root, '# Title\n\nShort.\n')
        self.assertEqual(pdfa.extract_abstract_via_ocr(self.pdf, mineru, workdir=self.work)['status'],
                         'no-heading')

    def test_repetitive_gibberish_rejected(self):
        mineru = fake_mineru(self.root, f'# Title\n\n## Abstract\n\n{"word " * 200}\n')
        self.assertEqual(pdfa.extract_abstract_via_ocr(self.pdf, mineru, workdir=self.work)['status'],
                         'too-short')

    def test_missing_stopwords_rejected(self):
        mineru = fake_mineru(self.root, '# Title\n\n## Abstract\n\n' + 'Alpha beta gamma delta epsilon zeta. ' * 20)
        self.assertEqual(pdfa.extract_abstract_via_ocr(self.pdf, mineru, workdir=self.work)['status'],
                         'too-short')


class QualityGateTests(unittest.TestCase):
    def test_accepts_real_style_abstract(self):
        self.assertTrue(pdfa.meets_ocr_quality(ABSTRACT))

    def test_rejects_short_text(self):
        self.assertFalse(pdfa.meets_ocr_quality('Too short.'))

    def test_requires_sentence_punctuation(self):
        text = ABSTRACT.replace('.', '')
        self.assertFalse(pdfa.meets_ocr_quality(text))


class FallbackTests(unittest.TestCase):
    """回退顺序：文字层可用时不得调用 OCR，文字层 no-text 时才转 OCR。"""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_text_layer_success_skips_ocr(self):
        calls = []

        def fake_text_layer(path, max_pages=3):
            return {'status': 'ok', 'abstract': 'from text layer', 'page': 1}

        def fake_ocr(*args, **kwargs):
            calls.append(args)
            return {'status': 'ok', 'abstract': 'from ocr', 'page': 1}

        original_text, original_ocr = pdfa.extract_abstract, pdfa.extract_abstract_via_ocr
        pdfa.extract_abstract, pdfa.extract_abstract_via_ocr = fake_text_layer, fake_ocr
        try:
            result = pdfa.extract_abstract_with_fallback(self.root / 'x.pdf', mineru='whatever')
        finally:
            pdfa.extract_abstract, pdfa.extract_abstract_via_ocr = original_text, original_ocr
        self.assertEqual(calls, [], '文字层成功时不应调用 OCR')
        self.assertEqual(result['source'], 'pdf')
        self.assertEqual(result['abstract'], 'from text layer')

    def test_partial_text_layer_still_falls_back_to_ocr(self):
        """扫描件常残留几个页眉字符，不能因为它有字符就跳过 OCR。"""
        calls = []

        def fake_text_layer(path, max_pages=3):
            return {'status': 'no-heading', 'page': 1}

        def fake_ocr(*args, **kwargs):
            calls.append(args)
            return {'status': 'ok', 'abstract': ABSTRACT, 'page': 1}

        original_text, original_ocr = pdfa.extract_abstract, pdfa.extract_abstract_via_ocr
        pdfa.extract_abstract, pdfa.extract_abstract_via_ocr = fake_text_layer, fake_ocr
        try:
            result = pdfa.extract_abstract_with_fallback(self.root / 'scan.pdf', mineru='whatever')
        finally:
            pdfa.extract_abstract, pdfa.extract_abstract_via_ocr = original_text, original_ocr
        self.assertEqual(len(calls), 1)
        self.assertEqual(result['source'], 'ocr')

    def test_both_fail_keeps_text_layer_status(self):
        def fake_text_layer(path, max_pages=3):
            return {'status': 'no-heading', 'page': 1}

        def fake_ocr(*args, **kwargs):
            return {'status': 'ocr-failed', 'page': 1}

        original_text, original_ocr = pdfa.extract_abstract, pdfa.extract_abstract_via_ocr
        pdfa.extract_abstract, pdfa.extract_abstract_via_ocr = fake_text_layer, fake_ocr
        try:
            result = pdfa.extract_abstract_with_fallback(self.root / 'x.pdf', mineru='whatever')
        finally:
            pdfa.extract_abstract, pdfa.extract_abstract_via_ocr = original_text, original_ocr
        self.assertEqual([result['status'], result['source'], result['ocrStatus']],
                         ['no-heading', '', 'ocr-failed'])

    def test_no_text_triggers_ocr(self):
        markdown = f'## Abstract\n\n{ABSTRACT}\n'

        def fake_text_layer(path, max_pages=3):
            return {'status': 'no-text', 'page': 1}

        def fake_ocr(*args, **kwargs):
            return {'status': 'ok', 'abstract': ABSTRACT, 'page': 1}

        original_text, original_ocr = pdfa.extract_abstract, pdfa.extract_abstract_via_ocr
        pdfa.extract_abstract, pdfa.extract_abstract_via_ocr = fake_text_layer, fake_ocr
        try:
            result = pdfa.extract_abstract_with_fallback(self.root / 'scan.pdf', mineru='whatever')
        finally:
            pdfa.extract_abstract, pdfa.extract_abstract_via_ocr = original_text, original_ocr
        self.assertEqual(result['source'], 'ocr')
        self.assertEqual(result['status'], 'ok')
        self.assertEqual(result['abstract'], ABSTRACT)
        self.assertIn('## Abstract', markdown)


if __name__ == '__main__':
    unittest.main()
