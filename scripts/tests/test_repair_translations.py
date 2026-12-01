"""在隔离库发布四种版本。通过中断真实文件改名和 SQL 事务覆盖相邻的恢复边界。"""
import io
import json
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from PIL import Image
from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

from scripts import repair_translations as repair


def pdf(label):
    writer = PdfWriter()
    font = DictionaryObject({NameObject('/Type'): NameObject('/Font'), NameObject('/Subtype'): NameObject('/Type1'),
                             NameObject('/BaseFont'): NameObject('/Helvetica')})
    for commands in (f'BT /F1 8 Tf 5 30 Td ({label}) Tj ET', '1 0 0 rg 2 3 40 20 re f'):
        page = writer.add_blank_page(width=100, height=50)
        page[NameObject('/Resources')] = DictionaryObject({NameObject('/Font'): DictionaryObject({
            NameObject('/F1'): writer._add_object(font)})})
        stream = DecodedStreamObject()
        stream.set_data(commands.encode())
        page[NameObject('/Contents')] = writer._add_object(stream)
    with io.BytesIO() as out:
        writer.write(out)
        return out.getvalue()


def put(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)


class RepairTests(unittest.TestCase):
    def setUp(self):
        base = repair.REPO / '.tmp-test'
        base.mkdir(exist_ok=True)
        temp = tempfile.TemporaryDirectory(prefix='tr-', dir=base)
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve() / 'library'
        self.work = self.root.parent / 'work'
        self.baseline = self.work / 'baseline.json'
        self.root.mkdir()
        rows, files = [], {}
        self.newer = self.root / repair.BASE / 'L025' / ('b' * 64)
        with repair.library_db.transaction(self.root) as db:
            repair.history.ensure_omitted(db)
            db.execute('CREATE TABLE translation_progress(paperId TEXT,generation TEXT,block TEXT)')
            for position, paper in enumerate(('L003', 'L025')):
                file = f'papers/{paper}.pdf'
                put(self.root / file, pdf('primary ' + paper))
                db.execute('INSERT INTO catalog_papers(id,position,file,details) VALUES(?,?,?,?)',
                           (paper, position, file, '{}'))
            for i, (paper, key) in enumerate(repair.TARGETS):
                relative = repair.BASE / paper / key
                directory = self.root / relative
                source = f'papers/{paper}.pdf'
                result = dict(key=key, model=f'test/{i}', sourceHash=repair.sha256(self.root / source),
                              completedAt=f'2026-01-0{i + 1}T12:00:00.000Z', pages=2, reviewPages=[2])
                repair.save(directory / 'result.json', result)
                put(directory / 'zh.pdf', pdf('translated ' + key[:8]))
                for path in (Path(source), relative / 'zh.pdf', relative / 'result.json'):
                    backup = self.work / 'original' / path
                    backup.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(self.root / path, backup)
                    files[path.as_posix()] = repair.sha256(backup)
                rows.append(dict(paperId=paper, **result, pdfHash=repair.sha256(directory / 'zh.pdf')))
                db.execute('INSERT INTO translation_diagnostics VALUES(?,?)', (f'{paper}/{key}', '缺正文'))
                status = ('running', 'queued', 'saving', 'cancelling')[i]
                repair.history.save(db, {'jobs': [dict(id=f'active-{i}', paperId=paper, key=key, model='live',
                                    status=status, percent=5, stage='活动中', createdAt='now', updatedAt='now')]})
                db.execute('INSERT INTO translation_progress VALUES(?,?,?)', (paper, key, '在途已翻译段'))
            db.execute('INSERT INTO translation_diagnostics VALUES(?,?)', ('L099/unknown', '另一版诊断'))
            db.execute('INSERT INTO translation_omitted_results VALUES(?,?)', ('L025', self.newer.name))
        put(self.newer / 'zh.md', '另一份译本'.encode())
        repair.save(self.newer / 'result.json', dict(key=self.newer.name, sourceHash=rows[-1]['sourceHash'],
                    model='test/newer', completedAt='2026-04-01T12:00:00Z', sections=1, images=0))
        repair.save(self.baseline, dict(root=str(self.root), translations=rows, files=files))
        self.versions = repair.load_versions(self.baseline)
        self.v = self.versions[0]

    def sql(self, statement):
        with repair.library_db.reader(self.root) as db:
            return list(map(tuple, db.execute(statement)))

    def stamps(self, directory):
        return {p.relative_to(directory): (p.stat().st_mtime_ns, repair.sha256(p))
                for p in directory.rglob('*') if p.is_file()}

    def test_文字层和无文字的彩色整页逐页保留_再次发布文件和数据库零改动(self):
        active = self.sql("SELECT * FROM translation_jobs WHERE status!='completed' ORDER BY id")
        progress = self.sql('SELECT * FROM translation_progress ORDER BY paperId,generation')
        newer = self.stamps(self.newer)
        with patch.object(repair.history, 'recover', side_effect=AssertionError('在线发布不能走启动恢复')):
            first = repair.repair(self.baseline)
            self.assertEqual([r['dbRowChanges'] for r in first], [2] * 4)
            for v in self.versions:
                result = repair.history.read_product(v.final)
                self.assertEqual(result, dict(v.legacy, sections=2, images=2))
                self.assertEqual(repair.tree_hashes(v.backup), v.old_hashes)
                self.assertFalse((v.final / 'zh.pdf').exists())
                body = (v.final / 'zh.md').read_text('utf8')
                self.assertIn(f'translated {v.key[:8]}', body)
                self.assertNotIn('primary', body)
                self.assertEqual(body.count('```text'), 1)
                self.assertEqual(body.count('旧译本标记此页需复核'), 1)
                self.assertIn('## 第 2 页\n\n> 旧译本标记此页需复核。', body)
                self.assertIn('](images/page-002.png)', body)
                with Image.open(v.final / 'images/page-002.png') as img:
                    self.assertEqual(img.size, (200, 100))
                    self.assertEqual(img.getpixel((12, 85)), (255, 0, 0))
                    self.assertEqual(img.getpixel((140, 20)), (255, 255, 255))
            live = self.stamps(self.root)
            backups = self.stamps(self.work / 'translation-backups')
            replay = repair.repair(self.baseline)
            self.assertEqual([r['dbRowChanges'] for r in replay], [0] * 4)
            self.assertEqual(self.stamps(self.root), live)
            self.assertEqual(self.stamps(self.work / 'translation-backups'), backups)
        self.assertEqual(self.stamps(self.newer), newer)
        self.assertEqual(self.sql('SELECT * FROM translation_omitted_results'), [('L025', self.newer.name)])
        self.assertEqual(self.sql('SELECT * FROM translation_diagnostics'), [('L099/unknown', '另一版诊断')])
        self.assertEqual(self.sql("SELECT * FROM translation_jobs WHERE status!='completed' ORDER BY id"), active)
        self.assertEqual(self.sql('SELECT * FROM translation_progress ORDER BY paperId,generation'), progress)
        self.assertEqual(self.sql("SELECT count(*) FROM translation_jobs WHERE status='completed'"), [(4,)])

    def test_页图写入中断后复用已完成页(self):
        record = repair.page_record

        def interrupt(page, path, number, review, writing):
            if number == 2:
                path.with_suffix('.part').write_bytes(b'partial')
                raise KeyboardInterrupt
            return record(page, path, number, review, writing)

        with patch.object(repair, 'page_record', side_effect=interrupt), self.assertRaises(KeyboardInterrupt):
            repair.repair_version(self.v)
        page = self.v.stage / 'images/page-001.png'
        stamp = page.stat().st_mtime_ns
        self.assertEqual(repair.tree_hashes(self.v.final), self.v.old_hashes)
        repair.repair_version(self.v)
        self.assertEqual((self.v.final / 'images' / page.name).stat().st_mtime_ns, stamp)
        self.assertFalse((self.v.final / 'images/page-002.part').exists())

    def test_旧目录移出后中断由实物备份和暂存目录续发(self):
        rename = Path.rename

        def interrupt(path, target):
            if path == self.v.stage:
                raise KeyboardInterrupt
            return rename(path, target)

        with patch.object(Path, 'rename', interrupt), self.assertRaises(KeyboardInterrupt):
            repair.repair_version(self.v)
        self.assertFalse(self.v.final.exists())
        self.assertEqual(repair.tree_hashes(self.v.backup), self.v.old_hashes)
        ready = repair.tree_hashes(self.v.stage)
        result = repair.repair_version(self.v)
        self.assertEqual((result['stateBefore'], result['history']), ('archived', 'added'))
        self.assertEqual(repair.tree_hashes(self.v.final), ready)

    def test_新版就位后数据库提交前中断只补历史(self):
        backfill = repair.history.backfill_version

        def interrupt(*args):
            backfill(*args)
            raise KeyboardInterrupt

        with (patch.object(repair.history, 'backfill_version', side_effect=interrupt),
              self.assertRaises(KeyboardInterrupt)):
            repair.repair_version(self.v)
        self.assertEqual(self.sql("SELECT count(*) FROM translation_jobs WHERE status='completed'"), [(0,)])
        stamps = self.stamps(self.v.final)
        self.assertEqual(len(self.sql('SELECT * FROM translation_diagnostics')), 5)
        row = repair.repair_version(self.v)
        self.assertEqual((row['stateBefore'], row['history']), ('published', 'added'))
        self.assertEqual(self.stamps(self.v.final), stamps)

    def test_锁内复核主文件路径内容和旧译本哈希(self):
        prepare = repair.prepare
        for change in ('source', 'path', 'legacy'):
            with self.subTest(change=change):
                v = self.v
                def changed(*args, **kwargs):
                    result = prepare(*args, **kwargs)
                    if change == 'path':
                        with repair.library_db.transaction(self.root) as db:
                            db.execute('UPDATE catalog_papers SET file=? WHERE id=?', ('papers/replaced.pdf', v.paper))
                    else:
                        file = self.root / v.source if change == 'source' else v.final / 'zh.pdf'
                        file.write_bytes(b'other')
                    return result

                with patch.object(repair, 'prepare', side_effect=changed), self.assertRaises(ValueError):
                    repair.repair_version(v)
                self.assertFalse(v.backup.exists())
                self.assertFalse((v.final / 'zh.md').exists())
                if change == 'path':
                    with repair.library_db.transaction(self.root) as db:
                        db.execute('UPDATE catalog_papers SET file=? WHERE id=?', (v.source, v.paper))
                else:
                    file = self.root / v.source if change == 'source' else v.final / 'zh.pdf'
                    shutil.copy2(self.work / 'original' / file.relative_to(self.root), file)

    def test_已删除历史只清诊断_异常新版和损坏备份不覆盖(self):
        v = self.v
        with repair.library_db.transaction(self.root) as db:
            db.execute('INSERT INTO translation_omitted_results VALUES(?,?)', (v.paper, v.key))
        self.assertEqual(repair.repair_version(v)['history'], 'omitted')
        self.assertEqual(self.sql("SELECT count(*) FROM translation_jobs WHERE status='completed'"), [(0,)])
        (v.final / 'zh.md').write_bytes(b'changed')
        with self.assertRaisesRegex(ValueError, '正文'):
            repair.repair_version(v)
        self.assertEqual((v.final / 'zh.md').read_bytes(), b'changed')
        (v.backup / 'result.json').write_bytes(b'changed backup')
        with self.assertRaisesRegex(ValueError, '移出的旧版'):
            repair.repair_version(v)

    def test_回填无法读取的成品说明在移出旧目录前拒绝(self):
        data = json.loads(self.baseline.read_bytes())
        row = data['translations'][0]
        row['completedAt'] = '2026-01-01'
        legacy = {k: v for k, v in row.items() if k not in ('paperId', 'pdfHash')}
        for folder in (self.v.original, self.v.final):
            repair.save(folder / 'result.json', legacy)
        data['files'][(self.v.relative / 'result.json').as_posix()] = repair.sha256(self.v.original / 'result.json')
        repair.save(self.baseline, data)
        with self.assertRaisesRegex(ValueError, '缺少时区'):
            repair.repair(self.baseline)
        self.assertFalse(self.v.backup.exists())
        self.assertEqual(repair.tree_hashes(self.v.final), repair.tree_hashes(self.v.original))

    def test_多余或缺失目标与损坏基线备份拒绝发布(self):
        data = json.loads(self.baseline.read_bytes())
        data['translations'].append(data['translations'][0])
        repair.save(self.baseline, data)
        with self.assertRaisesRegex(ValueError, '四个指定版本'):
            repair.repair(self.baseline)
        data['translations'].pop()
        repair.save(self.baseline, data)
        (self.v.original / 'zh.pdf').write_bytes(b'bad')
        with self.assertRaisesRegex(ValueError, '备份不符'):
            repair.repair(self.baseline)
        self.assertEqual(repair.tree_hashes(self.v.final), self.v.old_hashes)


if __name__ == '__main__':
    unittest.main()
