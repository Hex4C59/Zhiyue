import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { discoverPapers } from '../src/lib/paperDiscovery.js';
import { seed } from './helpers/sqliteFixture.js';

test('Scholar 每页 20 条，额度耗尽后从备用来源未查页接续且跨来源查重', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'scholar-test-'));
  const old = process.env.SERPAPI_API_KEY;
  process.env.SERPAPI_API_KEY = randomUUID();
  t.after(async () => {
    if (old === undefined) delete process.env.SERPAPI_API_KEY;
    else process.env.SERPAPI_API_KEY = old;
    await rm(root, { recursive: true, force: true });
  });
  seed(root, 'catalog', { records: [{ literature_id: 'L001', title: 'Already archived', doi: '10.1234/owned' }] });
  const args = { query: 'speech emotion', fromYear: 2021, toYear: 2024 };
  const calls: string[] = [];
  const request: typeof fetch = async input => {
    const u = new URL(String(input));
    calls.push(u.hostname);
    if (u.hostname === 'serpapi.com') {
      assert.equal(u.searchParams.get('num'), '20');
      if (u.searchParams.get('start') !== '0') return Response.json({ error: 'You have run out of searches.' }, { status: 429 });
      return Response.json({
        organic_results: ['owned', 'seen'].map(id => ({ title: id, link: `https://doi.org/10.1234/${id}`,
          publication_info: { summary: 'Author - Journal, 2024' }, snippet: 'excerpt' })),
        serpapi_pagination: { next: 'another page' },
      });
    }
    if (u.hostname === 'api.openalex.org' && u.searchParams.get('filter')?.startsWith('doi:')) {
      return Response.json({ results: [{ doi: 'https://doi.org/10.1234/seen',
        abstract_inverted_index: { Speech: [0], emotion: [1] } }] });
    }
    assert.equal(u.hostname, 'api.openalex.org');
    assert.equal(u.searchParams.get('per_page'), '20');
    const pageNumber = u.searchParams.get('page');
    assert.ok(pageNumber === '1' || pageNumber === '2');
    return Response.json({ meta: { count: 40 }, results: Array.from({ length: 20 }, (_, i) =>
      ({ display_name: `Study ${pageNumber}-${i}`, doi: `10.1234/p${pageNumber}-${i}`, publication_year: 2024 })) });
  };
  const first = await discoverPapers(root, 'chat', args, request);
  assert.equal(first.source, 'google_scholar');
  assert.equal(first.inLibrary, 1);
  assert.equal(first.nextPage, 2);
  assert.equal(first.candidates[0]?.title, 'seen');
  assert.equal(first.candidates[0]?.evidence, '摘要来自 OpenAlex');
  const second = await discoverPapers(root, 'chat', { ...args, page: 2, searchId: first.searchId }, request);
  assert.equal(second.source, 'openalex');
  assert.equal(second.page, 1);
  assert.equal(second.nextPage, 2);
  const third = await discoverPapers(root, 'chat', { ...args, source: 'openalex', page: second.nextPage!, searchId: first.searchId },
    request);
  assert.equal(third.page, 2);
  assert.ok(third.progress.saved >= 1 && third.progress.terms.length >= 1);
  const fallback = await discoverPapers(root, 'chat', args, async input => {
    const host = new URL(String(input)).hostname;
    if (host === 'api.openalex.org') return new Response('', { status: 429 });
    assert.equal(host, 'api.crossref.org');
    return Response.json({ message: { items: [], 'total-results': 0 } });
  });
  assert.equal(fallback.source, 'crossref');
});
