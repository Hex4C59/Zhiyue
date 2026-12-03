"""PDF 首页摘要抽取的纯函数测试，不依赖 reportlab 或真实 PDF。"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'workbench/python'))
import pdf_abstract as pdfa

BODY = ('We propose a universal speech emotion representation model that is pre-trained on open source '
        'unlabeled emotion data through self supervised online distillation and evaluated on IEMOCAP '
        'with consistent improvements across ten languages of speech emotion recognition datasets.')


def char(text, x, width=4.6, top=100.0):
    return {'text': text, 'x0': x, 'x1': x + width, 'top': top, 'bottom': top + 10, 'width': width}


def row(words, top=100.0, gap=2.9):
    """按词生成字符，词内字距为 0，词间留一个空格宽的间隙。"""
    chars, x = [], 10.0
    for index, word in enumerate(words):
        if index:
            x += gap
        for letter in word:
            chars.append(char(letter, x, top=top))
            x += 4.6
    return chars


class RowTextTests(unittest.TestCase):
    def test_inserts_space_between_words_with_zero_inner_gap(self):
        # 词内间隙为 0、词间约 2.9：阈值必须落在两者之间。
        text = pdfa.row_text(sorted(row(['We', 'propose', 'emotion2vec']), key=lambda c: c['x0']))
        self.assertEqual(text, 'We propose emotion2vec')

    def test_keeps_contiguous_letters_together(self):
        text = pdfa.row_text(sorted(row(['distillation']), key=lambda c: c['x0']))
        self.assertEqual(text, 'distillation')

    def test_falls_back_to_half_width_when_no_positive_gap(self):
        chars = [char(letter, 10 + i * 4.6) for i, letter in enumerate('framelevel')]
        self.assertEqual(pdfa.row_text(chars), 'framelevel')


class ColumnTests(unittest.TestCase):
    def test_splits_two_column_page(self):
        chars = [char('a', 40 + i, top=100 + (i % 40)) for i in range(120)]
        chars += [char('b', 340 + i, top=100 + (i % 40)) for i in range(120)]
        columns = pdfa.split_columns(chars, 595.3)
        self.assertEqual(len(columns), 2)
        self.assertTrue(all(c['text'] == 'a' for c in columns[0]))
        self.assertTrue(all(c['text'] == 'b' for c in columns[1]))

    def test_keeps_single_column_when_one_side_is_sparse(self):
        chars = [char('a', 40 + (i % 500)) for i in range(300)]
        self.assertEqual(len(pdfa.split_columns(chars, 595.3)), 1)

    def test_centre_aligned_text_is_not_split(self):
        # 两侧都有大量字符但中线附近也有字，属居中排版的单栏。
        chars = [char('a', 100 + i * 1.0) for i in range(300)]
        self.assertEqual(len(pdfa.split_columns(chars, 595.3)), 1)


class HyphenationTests(unittest.TestCase):
    def test_merges_line_break_hyphen_before_lowercase(self):
        merged = pdfa.merge_hyphenation(['online distilla-', 'tion data'])
        self.assertEqual(merged, ['online distillation data'])

    def test_keeps_hyphen_before_uppercase(self):
        merged = pdfa.merge_hyphenation(['WavLM-', 'Large model'])
        self.assertEqual(merged, ['WavLM-', 'Large model'])

    def test_joins_hyphen_split_inside_line(self):
        self.assertIn('framelevel', pdfa.clean_text(['frame- level loss']))


class LocateTests(unittest.TestCase):
    def test_finds_abstract_and_stops_at_introduction(self):
        lines = ['Title', 'Abstract', BODY, '1 Introduction', 'Body text.']
        result = pdfa.normalize_abstract_text(lines)
        self.assertEqual(result['status'], 'ok')
        self.assertIn('universal speech emotion', result['abstract'])
        self.assertNotIn('Body text', result['abstract'])

    def test_stops_at_keywords_and_index_terms(self):
        for term in ('Keywords', 'Index Terms', 'CCS Concepts'):
            result = pdfa.normalize_abstract_text(['Abstract', BODY, term, 'more'])
            self.assertEqual(result['status'], 'ok', term)
            self.assertNotIn('more', result['abstract'], term)

    def test_chinese_heading(self):
        body = '本文提出一种自监督语音情感表征模型，在多个语料库上验证了跨库迁移能力。' * 6
        result = pdfa.normalize_abstract_text(['摘 要', body, '关键词'])
        self.assertEqual(result['status'], 'ok')

    def test_inline_abstract_word_does_not_yield_full_abstract(self):
        # 行内含 abstract 时视为找到标题，但内容不足时只返回 too-short，不产出正文。
        result = pdfa.normalize_abstract_text(['This is an ad-hoc solution for abstract reasoning tasks.'])
        self.assertEqual(result['status'], 'too-short')
        self.assertNotIn('abstract', result)


class QualityTests(unittest.TestCase):
    def test_too_short_returns_status_without_text(self):
        result = pdfa.normalize_abstract_text(['Abstract', 'Short body.'])
        self.assertEqual(result['status'], 'too-short')
        self.assertNotIn('abstract', result)

    def test_no_heading_when_missing(self):
        self.assertEqual(pdfa.normalize_abstract_text(['Just some text', BODY])['status'], 'no-heading')

    def test_rejects_gibberish_that_fails_word_count(self):
        result = pdfa.normalize_abstract_text(['Abstract', 'ab ' * 120])
        self.assertEqual(result['status'], 'too-short')


class NoiseTests(unittest.TestCase):
    def test_drops_arxiv_watermark_and_page_number(self):
        text = pdfa.clean_text(['arXiv:2401.01234v2', '12', 'Real content here'])
        self.assertEqual(text, 'Real content here')

    def test_collapses_whitespace(self):
        self.assertEqual(pdfa.clean_text(['a   b', 'c  d']), 'a b c d')


class HeadingKeyTests(unittest.TestCase):
    def test_normalizes_spacing_and_punctuation(self):
        self.assertEqual(pdfa.heading_key('摘 要'), '摘要')
        self.assertEqual(pdfa.heading_key('1. Introduction'), '1introduction')


if __name__ == '__main__':
    unittest.main()
