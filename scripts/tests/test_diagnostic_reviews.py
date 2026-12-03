"""复验只匹配原任务、原诊断和已核对的文件。"""
from pathlib import Path
import json
import sqlite3
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT/'app/downloader'), str(ROOT/'app/workbench/python')]
from storage import database
import diagnostic_reviews as reviews
from common import save, sha256
from diagnostics_store import entry


class ReviewTests(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.root = Path(work.name).resolve()
        self.db = sqlite3.connect(':memory:')
        self.addCleanup(self.db.close)
        self.db.row_factory = sqlite3.Row
        self.db.executescript(database.SCHEMA)
        self.folder = self.root / '.zhiyue/batches/b'
        self.when = '2026-12-01T12:00:00Z'

    def stamp(self, row, evidence, proof):
        file = self.folder / evidence
        save(file, proof)
        reviews.register(self.root, self.db, row, reviews.fault_fingerprint(self.db, row), self.when,
                         f'b/{evidence}', sha256(file))

    def result(self, row):
        rows = [dict(row)]
        reviews.apply(self.root, self.db, rows)
        return rows[0].get('review')

    def test_回执失配或相同任务再一次失败会回到待处理(self):
        proof = dict(event='ieee_submitted', at=self.when, queueHash='a'*64, brokerId='test', pending=2)
        self.db.execute('INSERT INTO download_batches VALUES (?,?,?)', ('b', 'topic', json.dumps({'events': [proof]})))
        self.db.execute("INSERT INTO download_jobs VALUES ('j',1,'b','failed',null,null,?)", ('{"log":"failed"}',))
        self.db.execute("INSERT INTO download_steps VALUES ('j',1,?)", ('{"action":"ieee","status":"failed"}',))
        row = entry('job:j', self.when, 'error', 'download', 'j', '找不到启动器')
        self.stamp(row, 'ieee/test.json', proof)
        self.assertEqual(self.result(row)['state'], 'verified')
        self.db.execute("UPDATE download_jobs SET details=? WHERE id='j'", ('{"log":"failed again"}',))
        self.assertIsNone(self.result(row))
        self.db.execute("UPDATE download_jobs SET details=? WHERE id='j'", ('{"log":"failed"}',))
        (self.folder/'ieee/test.json').unlink()
        self.assertIsNone(self.result(row))

    def test_已核对页和字节仅对同一警告有效(self):
        pdf = self.root/'papers/test.pdf'
        pdf.parent.mkdir()
        pdf.write_bytes(b'fingerprint fixture')
        warning = '警告 A\n警告 B'
        proof = dict(verified=True, status='verified', sha256=sha256(pdf), warning=warning, pages=2,
                     evidence=dict(batch_id='b', item_id='i', forms=[dict(differences={})], renderers={}))
        for name in ('PDFium', 'Poppler'):
            proof['evidence']['renderers'][name] = {'comparisons': {
                kind: dict(match=True, page_counts=[2, 2]) for kind in ('keep_direct', 'keep_indirect')}}
        item = dict(status='archived', sha256=sha256(pdf), file='papers/test.pdf', pages=2,
                    validation={'parser_warnings': warning})
        self.db.execute("INSERT INTO download_items VALUES ('b','i',0,'archived','L1','papers/test.pdf',?)",
                        (json.dumps(item),))
        row = entry('item:b:i:parser_warnings', self.when, 'warning', 'download', 'L1 · i', warning)
        self.stamp(row, '复验/check.json', proof)
        self.assertEqual(self.result(row)['state'], 'verified')
        self.assertIsNone(self.result(dict(row, message='警告 B')))
        pdf.write_bytes(b'different contents')
        self.assertIsNone(self.result(row))
