import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { discoverPapers } from '../src/lib/paperDiscovery.js';
import { seed } from './helpers/sqliteFixture.js';

function entry(id: string, doi = '') {
  return `<entry><id>http://arxiv.org/abs/${id}</id><published>2025-03-09T01:02:03Z</published>
    <updated>2026-10-01T00:00:00Z</updated><title>Study ${id}</title><summary>Speech &amp; audio.</summary>
    <author><name>Bo Ma</name></author><category term="cs.SD"/><a:doi>${doi}</a:doi></entry>`;
}
function feed(entries: string[], total: number) {
  return new Response(`<feed xmlns="http://www.w3.org/2005/Atom" xmlns:a="http://arxiv.org/schemas/atom"
    xmlns:o="http://a9.com/-/spec/opensearch/1.1/"><o:totalResults>${total}</o:totalResults>${entries.join('')}</feed>`);
}

test('arXiv 按首次提交日期和学科翻页，跨版本与正式 DOI 排重', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'arxiv-search-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  seed(root, 'catalog', { records: [{ literature_id: 'L001', title: 'Journal title', doi: '10.1234/formal',
    versions: [{ source_url: 'https://arxiv.org/pdf/2401.12345v1.pdf' }, { arxiv_id: 'hep-th/9901001' }] }] });
  const args = { source: 'arxiv', query: 'speech emotion', category: 'cs.SD', fromYear: 2025, submittedTo: '2025-03-31' };
  const r = await discoverPapers(root, 'chat', args, async input => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://export.arxiv.org');
    assert.equal(url.searchParams.get('max_results'), '20');
    assert.equal(url.searchParams.get('search_query'),
      'all:"speech" AND all:"emotion" AND cat:cs.SD AND submittedDate:[202501010000 TO 202503312359]');
    return feed([entry('2401.12345v3'), entry('hep-th/9901001v2'), entry('2503.00001', '10.1234/formal'),
      ...Array.from({ length: 19 }, (_, i) => entry(`2503.00002v${i + 1}`, '10.1234/accepted'))], 21);
  });
  assert.deepEqual([r.scanned, r.inLibrary, r.repeated, r.nextPage], [22, 3, 18, 2]);
  assert.equal(r.candidates.length, 1);
  assert.deepEqual(r.candidates[0], { title: 'Study 2503.00002v1', abstract: 'Speech & audio.', arxivId: '2503.00002',
    version: 'v1', doi: '10.1234/accepted', submitted: '2025-03-09', year: 2025,
    url: 'https://arxiv.org/abs/2503.00002v1', authors: ['Bo Ma'], venue: 'arXiv', type: 'preprint',
    categories: ['cs.SD'], identity: 'doi:10.1234/accepted' });
  const next = await discoverPapers(root, 'chat', { ...args, page: 2, searchId: r.searchId }, async input => {
    assert.equal(new URL(String(input)).searchParams.get('start'), '20');
    return feed([entry('2503.00002v21')], 21);
  });
  assert.equal(next.repeated, 1);
  assert.equal(next.nextPage, null);
  const cross = await discoverPapers(root, 'chat', { source: 'crossref', query: 'speech', searchId: r.searchId },
    async () => Response.json({ message: { items: [{ DOI: '10.1234/accepted', title: ['Journal version'] }] } }));
  assert.equal(cross.repeated, 1);
  assert.ok(r.progress.saved >= 1 && r.progress.terms.length === 1);
});

test('arXiv 检索报告日期和服务故障', async () => {
  const args = { source: 'arxiv', query: 'emotion' };
  await assert.rejects(discoverPapers('', 'chat', { ...args, submittedFrom: '2025-02-31' }), /提交日期/);
  await assert.rejects(discoverPapers('', 'chat', args, async () => new Response('', { status: 429 })), /429/);
});
