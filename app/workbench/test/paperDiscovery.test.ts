import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { discoverPapers } from '../src/lib/paperDiscovery.js';
import { seed } from './helpers/sqliteFixture.js';

const query = 'cross corpus speech emotion recognition';
const work = (doi: string, title: string) => ({
  doi, id: 'https://openalex.org/W123', display_name: title, publication_year: 2024,
  authorships: [{ author: { display_name: 'Alex Ma' } }], abstract_inverted_index: { recognition: [1], Emotion: [0] },
});
const alexReply = (results: unknown[], count: number): typeof fetch => async () => Response.json({ meta: { count }, results });

test('联网翻页排除主次版本、题名匹配和重复，保留摘要依据', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'discovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  seed(root, 'catalog', { records: [{ literature_id: 'L028', doi: '10.1234/main', title: 'Local', authors: ['Ma, Alex'],
    year: '2024', versions: [{ doi: '10.1234/preprint', title: 'Preprint' }] }] });
  const first = await discoverPapers(root, 'chat', { query, source: 'openalex' }, alexReply(Array.from({ length: 20 }, (_, i) =>
    work(i % 2 ? '10.1234/preprint' : '10.1234/main', 'Already owned')), 36));
  assert.equal(first.inLibrary, 20);
  assert.equal(first.nextPage, 2);
  assert.deepEqual(first.candidates, []);
  const args = { query, source: 'openalex', searchId: first.searchId, page: 2, fromYear: 2021, toYear: 2025 };
  const request: typeof fetch = async url => {
    const u = new URL(String(url));
    assert.equal(u.searchParams.get('page'), '2');
    assert.match(u.searchParams.get('filter')!, /from_publication_date:2021-01-01/);
    return Response.json({ meta: { count: 36 }, results: [work('', 'LOCAL!'), work('10.1234/new', 'New study'),
      work('10.1234/new', 'New study'), { ...work('', 'Local'), authorships: [] }] });
  };
  const next = await discoverPapers(root, 'chat', args, request);
  assert.equal(next.nextPage, null);
  assert.deepEqual([next.inLibrary, next.uncertainIdentity], [0, 2]);
  assert.equal(next.repeated, 1);
  assert.deepEqual(next.candidates.map(c => [c.title, c.abstract, c.url]),
    [['New study', 'Emotion recognition', 'https://doi.org/10.1234/new']]);
  const repeated = await discoverPapers(root, 'chat', args, request);
  assert.deepEqual([repeated.inLibrary, repeated.uncertainIdentity, repeated.candidates.length],
    [next.inLibrary, next.uncertainIdentity, 0]);
  assert.equal(repeated.repeated, next.repeated + next.candidates.length);
  const cross: typeof fetch = async () => Response.json({ message: { 'total-results': 2, items: [
    { DOI: '10.1234/NEW', title: ['A different spelling'] },
    { DOI: '10.1234/another', title: ['Another study'], published: { 'date-parts': [[2024]] } },
  ] } });
  const other = await discoverPapers(root, 'chat', { searchId: first.searchId, query, source: 'crossref' }, cross);
  assert.deepEqual(other.candidates.map(c => [c.doi, c.abstract]), [['10.1234/another', '']]);
  assert.equal(other.repeated, 1);
});

test('无效年份、限流及异常载荷不误报为零候选', async () => {
  await assert.rejects(discoverPapers('', 'chat', { query, fromYear: 2025, toYear: 2021 }), /年份/);
  await assert.rejects(discoverPapers('', 'chat', { query, source:'openalex' }, async () => new Response('', {status: 429})), /HTTP 429/);
  await assert.rejects(discoverPapers('', 'chat', { query, source:'openalex' }, async () => Response.json({})), /格式异常/);
});
