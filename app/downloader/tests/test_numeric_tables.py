import sys
import tempfile
import unittest
from pathlib import Path

from pypdf import PdfWriter

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'workbench' / 'python'))
from numeric_tables import restore_numeric_tables


class NumericTableTests(unittest.TestCase):
    def test_regular_decimals_are_preserved_without_reading_pdf(self):
        normal = '| Method | UA | F1 |\n| --- | --- | --- |\n| A | 68.50 | 67.59 |'
        self.assertEqual(restore_numeric_tables(normal, None, None), (normal, 0))

    def test_glued_values_without_matching_pdf_table_keep_the_original_data(self):
        glued = '| Method | UA | F1 |\n| --- | --- | --- |\n| A B | 68.5070.27 | 67.5969.70 |'
        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp)
            pdf = folder / 'blank.pdf'
            with PdfWriter() as writer:
                writer.add_blank_page(width=300, height=300)
                writer.write(pdf)
            result, count = restore_numeric_tables(glued, pdf, folder)
            self.assertEqual(count, 0)
            self.assertTrue(result.startswith(glued))
            self.assertIn('请以原文 PDF 为准', result)
            self.assertEqual(list(folder.glob('*.png')), [])
