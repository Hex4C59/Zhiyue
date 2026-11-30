import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { discoverPapers } from '../src/lib/paperDiscovery.js';
import { seed } from './helpers/sqliteFixture.js';

test('Scholar 已有库内记录除外，额度耗尽后从备用第一页接续并跨来源查重', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'scholar-test-'));
  const old = process.env.SERPAPI_API_KEY;
  process.env.SERPAPI_API_KEY = randomUUID();
  t.after(async () => {
    if (old === undefined) delete process.env.SERPAPI_API_KEY;
    else process.env.SERPAPI_API_KEY = old;
    await rm(root, { recursive: true, force: true });
  });
  seed(root, 'catalog', { records: [{ literature_id:'L001', title:'Already archived', doi:'10.1234/owned' }] });
  const args = { query:'speech emotion', fromYear:2021, toYear:2024 };
  const calls: string[] = [];
  const request: typeof fetch = async input => {
    const u = new URL(String(input));
    calls.push(u.hostname);
    if (u.hostname === 'serpapi.com') {
      assert.equal(u.searchParams.get('engine'), 'google_scholar');
      assert.equal(u.searchParams.get('as_ylo'), '2021');
      if (u.searchParams.get('start') !== '0') return Response.json({error:'You have run out of searches.'}, {status:429});
      return Response.json({organic_results:['owned','seen'].map(id => ({title:id, link:`https://doi.org/10.1234/${id}`,
        publication_info:{summary:'Author - Journal, 2024'}, snippet:'excerpt'})), serpapi_pagination:{next:'another page'}});
    }
    assert.equal(u.searchParams.has('api_key') && u.searchParams.get('api_key') === process.env.SERPAPI_API_KEY, false);
    assert.equal(u.hostname, 'api.openalex.org');
    return Response.json({ meta:{count:24}, results:Array.from({length:12}, (_, i) => ({display_name:`Study ${i}`,
      doi:`10.1234/${i === 0 ? 'seen' : `page${u.searchParams.get('page')}-${i}`}`, publication_year:2024})) });
  };
  const first = await discoverPapers(root, 'chat', args, request);
  assert.equal(first.source, 'google_scholar');
  assert.equal(first.inLibrary, 1);
  assert.equal(first.nextPage, 2);
  assert.equal(first.candidates[0]?.abstract, '');
  const second = await discoverPapers(root, 'chat', {...args, page:2, searchId:first.searchId}, request);
  assert.equal(second.source, 'openalex');
  assert.equal(second.page, 1);
  assert.equal(second.nextPage, 2);
  assert.equal(second.repeated, 1);
  await discoverPapers(root, 'chat', {...args, source:second.source, page:2, searchId:first.searchId}, request);
  assert.deepEqual(calls,['serpapi.com','serpapi.com','api.openalex.org','api.openalex.org']);
  const fallback = await discoverPapers(root, 'chat', args, async input => {
    const host = new URL(String(input)).hostname;
    if (host === 'api.openalex.org') return new Response('', {status:429});
    assert.equal(host, 'api.crossref.org');
    return Response.json({message:{items:[], 'total-results':0}});
  });
  assert.equal(fallback.source, 'crossref');
});
