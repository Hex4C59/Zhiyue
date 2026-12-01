"""在独立的一页 PDF 上核验两种透明组取值，所有样本都在任务临时目录下生成。"""
import io
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from pypdf import PdfReader
from pypdf.generic import IndirectObject

from scripts import verify_pdf_groups as audit


def sample(indirect: bytes, *, reverse=False) -> tuple[bytes, str]:
    def stream(attributes, content):
        length = str(len(content)).encode('ascii')
        return b'<< ' + attributes + b' /Length ' + length + b' >>\nstream\n' + content + b'\nendstream'

    direct = b'/Group << /S /Transparency /K false /I false >>'
    reference = b'/Group 6 0 R'
    first, second = (reference, direct) if reverse else (direct, reference)
    decoys = b'\n/Nested << /Group /Decoy >> /Note (literal /Group 6 0 R)\n% /Group 6 0 R\n'
    form = b'/Type /XObject /Subtype /Form /BBox [0 0 72 72] /Resources <<>>\n' + first + decoys + second
    page = (b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 180 90] /Contents 4 0 R '
            b'/Resources << /XObject << /Fm 5 0 R >> /Font << /F1 7 0 R >> >> >>')
    objects = [b'<< /Type /Catalog /Pages 2 0 R >>', b'<< /Type /Pages /Count 1 /Kids [3 0 R] >>', page,
               stream(b'', b'q /Fm Do Q\nBT /F1 12 Tf 5 48 Td (Group sample) Tj ET'),
               stream(form + b'\n/FormType 1', b'% /Group 6 0 R\nq Q'), indirect,
               b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']
    data = bytearray(b'%PDF-1.7\n')
    offsets = []
    for number, obj in enumerate(objects, 1):
        offsets.append(len(data))
        data.extend(f'{number} 0 obj\n'.encode() + obj + b'\nendobj\n')
    xref = len(data)
    data.extend(f'xref\n0 {len(objects) + 1}\n0000000000 65535 f \n'.encode())
    for offset in offsets:
        data.extend(f'{offset:010} 00000 n \n'.encode())
    data.extend(f'trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n'.encode())
    end = data.index(b'\n/FormType 1')
    return bytes(data), f'Multiple definitions in dictionary at byte {hex(end)} for key /Group\n'


class VerifyPdfGroupsTests(unittest.TestCase):
    def setUp(self):
        audit.WORK.mkdir(exist_ok=True, parents=True)
        temporary = tempfile.TemporaryDirectory(dir=audit.WORK, prefix='test-pdf-groups-')
        self.addCleanup(temporary.cleanup)
        self.work = Path(temporary.name)
        self.source = self.work / '样本.pdf'

    def verify(self, group, *, reverse=False, extra_warning=''):
        data, warning = sample(group, reverse=reverse)
        self.source.write_bytes(data)
        validation = {'sha256': audit.digest(data), 'pages': 1, 'parser_warnings': warning + extra_warning}
        report = audit.verify_pdf(self.source, self.work, validation, (5,))
        self.assertEqual(self.source.read_bytes(), data)
        self.assertEqual(report['warning'], validation['parser_warnings'])
        return report

    def test_等价组含省略默认值时两种保留方式均逐页通过(self):
        report = self.verify(b'<< /Type /Group /S /Transparency >>', reverse=True)
        self.assertTrue(report['verified'], report['evidence']['reasons'])
        form, = report['evidence']['forms']
        self.assertEqual(form['differences'], {})
        self.assertEqual(form['indirect']['reference'], '6 0 R')
        self.assertEqual(form['page_resource_references'], [1])
        data = self.source.read_bytes()
        for keep, remove in [('direct', 'indirect'), ('indirect', 'direct')]:
            copy = report['evidence']['copies']['keep_' + keep]
            candidate = (self.work / copy['file']).read_bytes()
            start, end = form[remove]['span']
            self.assertEqual(candidate, data[:start] + b' ' * (end - start) + data[end:])
            self.assertEqual(copy['parser_warnings'], '')
            with PdfReader(io.BytesIO(candidate), strict=True) as reader, PdfReader(io.BytesIO(data)) as original:
                self.assertEqual(reader.xref, original.xref)
                obj = reader.get_object(5)
                self.assertEqual(isinstance(obj.raw_get('/Group'), IndirectObject), keep == 'indirect')
                self.assertEqual(obj['/Nested']['/Group'], '/Decoy')
                self.assertEqual(obj.get_data(), b'% /Group 6 0 R\nq Q')
        for result in report['evidence']['renderers'].values():
            self.assertTrue(all(c['match'] for c in result['comparisons'].values()))
            page, = result['documents']['original']
            self.assertGreater(page['text_bytes'], 0)
            self.assertEqual(page['size_px'], [360, 180])
            self.assertEqual(len(page['pixels_sha256']), 64)

    def test_隔离和色彩空间不同时即使两引擎像素相同也保留待核实(self):
        report = self.verify(b'<< /Type /Group /CS /DeviceRGB /I true /S /Transparency >>')
        self.assertFalse(report['verified'])
        self.assertEqual(report['status'], 'pending')
        form, = report['evidence']['forms']
        self.assertEqual(form['differences'], {'/I': {'direct': False, 'indirect': True},
                                               '/CS': {'direct': None, 'indirect': '/DeviceRGB'}})
        for result in report['evidence']['renderers'].values():
            self.assertEqual(set(result['comparisons']), {'keep_direct', 'keep_indirect'})
            self.assertTrue(all(c['match'] for c in result['comparisons'].values()))

    def test_台账若含额外警告则不能验证为真(self):
        report = self.verify(b'<< /S /Transparency >>', extra_warning='另一条警告\n')
        self.assertFalse(report['verified'])
        self.assertNotEqual(report['warning'], report['evidence']['observed_parser_warnings'])

    def test_缺少第二种渲染器时报告保留已完成的证据(self):
        with patch.object(audit, 'poppler_pages', side_effect=FileNotFoundError('pdftoppm')):
            report = self.verify(b'<< /S /Transparency >>')
        self.assertFalse(report['verified'])
        self.assertTrue(report['evidence']['renderers']['PDFium']['comparisons']['keep_direct']['match'])
        self.assertIn('FileNotFoundError', report['evidence']['reasons'][0])

    def test_逐页差异记录区分尺寸文字像素和缺页(self):
        page = {'size_pt': [20, 10], 'rotation': 0, 'size_px': [40, 20], 'text_sha256': 'a', 'pixels_sha256': 'b'}
        pages = [page, page, page]
        candidate = [dict(page, size_pt=[10, 20]), dict(page, text_sha256='c', pixels_sha256='d')]
        result = audit.compare_pages(pages, candidate, 3)
        self.assertFalse(result['match'])
        self.assertEqual(result['page_counts'], [3, 2])
        self.assertEqual(result['differences']['size_pt'], [1])
        self.assertEqual(result['differences']['text_sha256'], [2])
        self.assertEqual(result['differences']['pixels_sha256'], [2])
        self.assertFalse(audit.compare_pages(pages[:2], pages[:2], 3)['match'])


if __name__ == '__main__':
    unittest.main()
