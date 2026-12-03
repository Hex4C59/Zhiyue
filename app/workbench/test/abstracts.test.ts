import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { backfillAbstracts } from '../src/lib/abstractBackfill.js';
import { libraryDbSync } from '../src/lib/libraryDb.js';
import { Library } from '../src/lib/library.js';
import { searchLocalPapers } from '../src/lib/localSearch.js';
import { resolvePython, runCli } from '../src/lib/python.js';
import { seed } from './helpers/sqliteFixture.js';

const long = (text: string) => `${text} ${'This study reports cross-corpus experiments on speech emotion. '.repeat(2)}`.slice(0, 400);
const doi = '10.1234/paper-1';

async function root(t: test.TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'abstracts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('摘要存取往返：重复写入覆盖且不产生重复行', async t => {
  const dir = await root(t);
  const first = libraryDbSync<{ saved: number; total: number }>(dir, 'abstracts.save', {
    items: [{ doi: doi.toUpperCase(), abstract: long('First'), source: 'openalex' },
      { doi: '10.1234/second', abstract: long('Second'), source: 'crossref' }],
  });
  assert.deepEqual([first.saved, first.total], [2, 2]);
  const again = libraryDbSync<{ total: number }>(dir, 'abstracts.save', {
    items: [{ doi, abstract: long('Replaced'), source: 'manual' }],
  });
  assert.equal(again.total, 2);
  const read = libraryDbSync<Record<string, { abstract: string; source: string }>>(dir, 'abstracts.read', { dois: [doi] });
  assert.equal(read[doi]?.source, 'manual');
  assert.match(read[doi]?.abstract ?? '', /Replaced/);
});

test('校验 DOI、长度与来源，均给中文错误', async t => {
  const dir = await root(t);
  const save = (items: unknown[]) => () => libraryDbSync(dir, 'abstracts.save', { items });
  assert.throws(save([{ doi: 'not-a-doi', abstract: long('x'), source: 'openalex' }]), /DOI/);
  assert.throws(save([{ doi, abstract: 'too short', source: 'openalex' }]), /至少需要/);
  assert.throws(save([{ doi, abstract: 'x'.repeat(4001), source: 'openalex' }]), /不能超过/);
  assert.throws(save([{ doi, abstract: long('x'), source: 'scihub' }]), /来源/);
  assert.throws(save([]), /1 至 200/);
});

test('重建书目索引不影响已存摘要', async t => {
  const dir = await root(t);
  await seedCatalog(dir);
  libraryDbSync(dir, 'abstracts.save', { items: [{ doi, abstract: long('Keep me'), source: 'openalex' }] });
  await runCli({ root: dir, python: resolvePython(), args: ['catalog'] });
  const read = libraryDbSync<Record<string, { abstract: string }>>(dir, 'abstracts.read', { dois: [doi] });
  assert.match(read[doi]?.abstract ?? '', /Keep me/);
});

async function seedCatalog(dir: string, extra: Record<string, unknown> = {}): Promise<void> {
  seed(dir, 'catalog', { records: [{ literature_id: 'L001', title: 'Paper one', doi, file: 'papers/a.pdf',
    year: '2024', authors: ['Ma'], ...extra }] });
  // catalog 命令要求库根有 README 作为索引来源。
  await writeFile(path.join(dir, 'README.md'),
    '| 编号 | 年份 | 作者 | 题名 |\n| --- | --- | --- | --- |\n| L001 | 2024 | Ma | [Paper one](<papers/a.pdf>) |\n',
    { flag: 'wx' }).catch(() => undefined);
}

test('索引读取时注入摘要，无 DOI 的文献为空字符串', async t => {
  const dir = await root(t);
  seed(dir, 'catalog', { records: [
    { literature_id: 'L001', title: 'With doi', doi, file: 'papers/a.pdf' },
    { literature_id: 'L002', title: 'No doi', file: 'papers/b.pdf' },
  ] });
  libraryDbSync(dir, 'abstracts.save', { items: [{ doi, abstract: long('Injected'), source: 'openalex' }] });
  const library = new Library({ root: dir, stateDir: path.join(dir, '.zhiyue/data') });
  const papers = (await library.getLibrary()).papers;
  const withDoi = papers.find(p => p.literature_id === 'L001');
  const without = papers.find(p => p.literature_id === 'L002');
  assert.match(String(withDoi?.abstract), /Injected/);
  assert.equal(withDoi?.abstractSource, 'openalex');
  assert.equal(without?.abstract, '');
});

test('补全幂等，且在两条来源都失败时不写空值', async t => {
  const dir = await root(t);
  await seedCatalog(dir);
  const ok = async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === 'api.openalex.org') {
      return Response.json({ results: [{ doi: `https://doi.org/${doi}`, abstract_inverted_index: {
        Cross: [0], corpus: [1], speech: [2], emotion: [3],
        ...Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`word${i}`, [i + 4]])),
      } }] });
    }
    return new Response('', { status: 404 });
  };
  const first = await backfillAbstracts(dir, 10, ok as typeof fetch);
  assert.deepEqual([first.requested, first.found, first.missing.length], [1, 1, 0]);
  const second = await backfillAbstracts(dir, 10, ok as typeof fetch);
  assert.deepEqual([second.requested, second.found, second.remaining], [0, 0, 0]);
  const failing = await root(t);
  await seedCatalog(failing);
  const bad = (async () => new Response('', { status: 503 })) as typeof fetch;
  const result = await backfillAbstracts(failing, 10, bad);
  assert.deepEqual([result.found, result.missing], [0, [doi]]);
  const stored = libraryDbSync<Record<string, unknown>>(failing, 'abstracts.read', { dois: [doi] });
  assert.deepEqual(stored, {});
});

test('仅摘要含关键词时可被检索命中，分数低于题名命中', async t => {
  const dir = await root(t);
  seed(dir, 'catalog', { records: [
    { literature_id: 'L001', title: 'Unrelated study', doi, file: 'papers/a.pdf', year: '2024' },
    { literature_id: 'L002', title: 'Cross corpus speech emotion', doi: '10.1234/paper-2', file: 'papers/b.pdf', year: '2024' },
  ] });
  libraryDbSync(dir, 'abstracts.save', {
    items: [{ doi, abstract: long('We evaluate cross-corpus transfer with frozen encoders.'), source: 'crossref' }],
  });
  const library = new Library({ root: dir, stateDir: path.join(dir, '.zhiyue/data') });
  const papers = (await library.getLibrary()).papers;
  const hits = searchLocalPapers(papers, 'cross-corpus');
  assert.equal(hits[0]?.paper.literature_id, 'L002', '题名命中应排在摘要命中之前');
  const abstractOnly = searchLocalPapers(papers, 'frozen');
  assert.deepEqual(abstractOnly.map(h => h.paper.literature_id), ['L001']);
});
