import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { executeToolCall } from '../src/lib/chatTools.js';
import { libraryDbSync } from '../src/lib/libraryDb.js';
import { seed } from './helpers/sqliteFixture.js';

const searchId = '11111111-2222-3333-4444-555555555555';
const chat = { id: 'chat-1', title: '检索', paperIds: [], messages: [], noteDrafts: [], documentDrafts: [], createdAt: '' };
const root = async (t: test.TestContext): Promise<string> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'discovery-pool-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  seed(dir, 'catalog', { records: [] });
  return dir;
};
type Entry = { value: Record<string, unknown>; keys: string[] };
const call = async <T>(dir: string, tool: string, args: Record<string, unknown>): Promise<T> => {
  const [item] = await executeToolCall({ root: dir } as never, chat as never, tool, args);
  return JSON.parse((item as { text: string }).text) as T;
};
const paper = (extra: Record<string, unknown> = {}) => ({
  title: 'Self-supervised speech emotion representation', doi: '10.1234/paper', url: 'https://doi.org/10.1234/paper',
  authors: ['Bo Ma'], year: 2024, venue: 'arXiv', abstract: 'Speech emotion.', ...extra,
});
const keys = (p: Record<string, unknown>): string[] => [
  `doi:${p.doi}`, `url:${p.url}`, ...(typeof p.arxivId === 'string' ? [`arxiv:${p.arxivId}`] : []),
];
const round = (dir: string, source: string, page: number, items: Entry[], extra: Record<string, unknown> = {}) =>
  libraryDbSync(dir, 'discovery.round', {
    scope: [chat.id, searchId], term: 'term-1',
    candidates: items, page: { term: 'term-1', source, page, scanned: items.length, inLibrary: 0, repeated: 0, next: null, ...extra },
  });

/** 先关库再删目录：WAL 残留会让删除卡在重试。 */
async function dispose(t: test.TestContext, dir: string, close: () => void): Promise<void> {
  t.after(async () => {
    close();
    await rm(dir, { recursive: true, force: true });
  });
}

test('library_search 经工具层返回分页与更完整字段', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'local-search-tool-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const papers = Array.from({ length: 25 }, (_, i) => ({
    id: `L${i + 1}`, literature_id: `L${String(i + 1).padStart(3, '0')}`, title: `Speech survey ${i}`,
    titleZh: `语音综述${i}`, authors: ['Ma'], year: 2020 + (i % 3), doi: `10.1234/${i}`,
    venue: 'ICASSP', abstract: 'about speech', file: `papers/p${i}.pdf`, category: 'C', subcategory: '',
    notes: [], readStatus: 'unread', starred: false,
  }));
  const host = { root: dir, library: { getLibrary: async () => ({ papers, categories: [], stats: {} }) } };
  const [item] = await executeToolCall(host as never, chat as never, 'library_search',
    { query: 'speech survey', limit: 10, offset: 20 });
  const page = JSON.parse((item as { text: string }).text) as {
    total: number; returned: number; offset: number; nextOffset: number | null;
    hits: Array<Record<string, unknown>>;
  };
  assert.deepEqual([page.total, page.returned, page.offset, page.nextOffset], [25, 5, 20, null]);
  assert.deepEqual(Object.keys(page.hits[0] ?? {}).sort(),
    ['abstract', 'abstractSource', 'authors', 'category', 'doi', 'file', 'literature_id', 'matched', 'partial', 'score',
      'title', 'titleZh', 'venue', 'year']);
  assert.equal(page.hits[0]?.readStatus, undefined, '界面状态不应进入对话');
  await assert.rejects(executeToolCall(host as never, chat as never, 'library_search', { query: 'x', limit: 99 }),
    /1至50/);
});

test('进度按检索式分组并带上可读查询与年份', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'discovery-labels-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  seed(root, 'catalog', { records: [] });
  const round = (term: string, label: Record<string, unknown>, source: string, page: number) =>
    libraryDbSync(root, 'discovery.round', { scope: [chat.id, searchId], term,
      candidates: [], page: { term, label, source, page, scanned: 20, inLibrary: 0, repeated: 0, next: null } });
  round('t1', { query: 'speech emotion', fromYear: 2021, toYear: 2025 }, 'openalex', 1);
  round('t1', { query: 'speech emotion', fromYear: 2021, toYear: 2025 }, 'google_scholar', 1);
  round('t2', { query: 'emotion2vec', fromYear: null, toYear: null }, 'arxiv', 2);
  const progress = libraryDbSync<{ terms: Array<{ term: string; query: string; source: string; pages: number;
    lastPage: number; nextPage: number; fromYear: number | null; toYear: number | null }> }>(
    root, 'discovery.progress', { scope: [chat.id, searchId] });
  assert.equal(progress.terms.length, 3);
  const speech = progress.terms.find(item => item.term === 't1' && item.source === 'openalex');
  assert.deepEqual([speech?.query, speech?.fromYear, speech?.toYear], ['speech emotion', 2021, 2025]);
  const arxiv = progress.terms.find(item => item.term === 't2');
  assert.deepEqual([arxiv?.query, arxiv?.fromYear], ['emotion2vec', null]);
});

test('缺少检索式表时自动补建，不报错', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'discovery-terms-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  seed(root, 'catalog', { records: [] });
  libraryDbSync(root, 'discovery.progress', { scope: [chat.id, searchId] });
  const file = path.join(root, '.zhiyue/data/library.sqlite');
  const db = new DatabaseSync(file);
  db.exec('DROP TABLE discovery_terms');
  db.close();
  const progress = libraryDbSync<{ terms: unknown[] }>(root, 'discovery.progress', { scope: [chat.id, searchId] });
  assert.deepEqual(progress.terms, []);
  libraryDbSync(root, 'discovery.round', { scope: [chat.id, searchId], term: 't1', candidates: [],
    page: { term: 't1', label: { query: 'speech', fromYear: null, toYear: null }, source: 'openalex', page: 1,
      scanned: 20, inLibrary: 0, repeated: 0, next: null } });
  const again = libraryDbSync<{ terms: Array<{ query: string }> }>(root, 'discovery.progress',
    { scope: [chat.id, searchId] });
  assert.equal(again.terms[0]?.query, 'speech');
});

test('一篇一行：多个去重键只落一条主记录', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'discovery-pool-'));
  seed(dir, 'catalog', { records: [] });
  let db: DatabaseSync | undefined;
  await dispose(t, dir, () => db?.close());
  const value = paper({ arxivId: '2401.01234', url: 'https://arxiv.org/abs/2401.01234v2' });
  round(dir, 'arxiv', 1, [{ value, keys: keys(value) }]);
  db = new DatabaseSync(path.join(dir, '.zhiyue/data/library.sqlite'));
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM discovery_keys').get() as { n: number }).n, 3);
  const pool = db.prepare('SELECT identity FROM discovery_pool').all() as Array<{ identity: string }>;
  assert.deepEqual(pool.map(r => r.identity), ['doi:10.1234/paper']);
  const listed = await call<{ total: number; candidates: Array<{ identity: string }> }>(dir, 'get_search_candidates', { searchId });
  assert.equal(listed.total, 1);
  assert.deepEqual(listed.candidates.map(c => c.identity), ['doi:10.1234/paper']);
});

test('跨来源重复计入 repeated，库内 DOI 与次版本 arXiv 编号被排除', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'discovery-own-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  seed(dir, 'catalog', { records: [{ literature_id: 'L001', title: 'Owned', doi: '10.1234/owned',
    versions: [{ arxiv_id: '2401.99999' }] }] });
  const first = paper();
  const filtered = libraryDbSync<{ candidates: unknown[]; inLibrary: number; repeated: number }>(dir, 'discovery.filter', {
    scope: [chat.id, searchId], candidates: [
      { value: paper({ doi: '10.1234/owned' }), keys: keys(paper({ doi: '10.1234/owned' })) },
      { value: paper({ doi: '', url: 'https://arxiv.org/abs/2401.99999' }), keys: ['url:https://arxiv.org/abs/2401.99999', 'arxiv:2401.99999'] },
      { value: first, keys: keys(first) },
    ],
  });
  assert.deepEqual([filtered.inLibrary, filtered.repeated, filtered.candidates.length], [2, 0, 1]);
  round(dir, 'openalex', 1, [{ value: first, keys: keys(first) }]);
  const again = libraryDbSync<{ candidates: unknown[]; repeated: number }>(dir, 'discovery.filter', {
    scope: [chat.id, searchId], candidates: [{ value: { ...first, url: 'https://example.org/x', doi: '' },
      keys: ['url:https://example.org/x'] }],
  });
  assert.equal(again.repeated, 0, '无共享键时按新候选处理');
  const dup = libraryDbSync<{ repeated: number }>(dir, 'discovery.filter', {
    scope: [chat.id, searchId], candidates: [{ value: first, keys: ['url:https://mirror.example/paper'] }],
  });
  assert.equal(dup.repeated, 0);
});

test('判定写入后重启仍可读回，未命中 identity 出现在 missing', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'discovery-pool-'));
  seed(dir, 'catalog', { records: [] });
  const value = paper();
  round(dir, 'openalex', 1, [{ value, keys: keys(value) }]);
  const saved = await call<{ updated: number; missing: string[]; progress: { judged: number } }>(
    dir, 'judge_search_candidates', { searchId, items: [
      { identity: 'doi:10.1234/paper', verdict: 'uncertain', reason: '摘要未说明跨语料库', evidence: '摘要只有模型描述' },
      { identity: 'doi:10.1234/missing', verdict: 'excluded', reason: '不相关' },
    ] });
  assert.equal(saved.updated, 1);
  assert.deepEqual(saved.missing, ['doi:10.1234/missing']);
  assert.equal(saved.progress.judged, 1);
  const reopened = new DatabaseSync(path.join(dir, '.zhiyue/data/library.sqlite'));
  await dispose(t, dir, () => reopened.close());
  assert.equal((reopened.prepare('SELECT COUNT(*) AS n FROM discovery_pool WHERE judgment IS NOT NULL')
    .get() as { n: number }).n, 1);
  const listed = await call<{ candidates: Array<{ judgment: { verdict: string; reason: string } }> }>(
    dir, 'get_search_candidates', { searchId });
  assert.deepEqual(listed.candidates[0]?.judgment.verdict, 'uncertain');
});

test('按判定过滤并分页，越界参数返回中文错误', async t => {
  const dir = await root(t);
  round(dir, 'openalex', 1, [{ value: paper({ title: 'A', doi: '10.1234/a', url: 'https://doi.org/10.1234/a' }),
    keys: ['doi:10.1234/a', 'url:https://doi.org/10.1234/a'] }, { value: paper({ title: 'B', doi: '10.1234/b',
    url: 'https://doi.org/10.1234/b' }), keys: ['doi:10.1234/b', 'url:https://doi.org/10.1234/b'] }]);
  await call(dir, 'judge_search_candidates', { searchId, items: [
    { identity: 'doi:10.1234/a', verdict: 'included', reason: '符合' }] });
  const unjudged = await call<{ total: number; candidates: Array<{ identity: string }> }>(
    dir, 'get_search_candidates', { searchId, verdict: 'unjudged' });
  assert.deepEqual([unjudged.total, unjudged.candidates.length, unjudged.candidates[0]?.identity], [1, 1, 'doi:10.1234/b']);
  const included = await call<{ total: number; candidates: Array<{ identity: string }> }>(
    dir, 'get_search_candidates', { searchId, verdict: 'included' });
  assert.deepEqual(included.candidates.map(c => c.identity), ['doi:10.1234/a']);
  const paged = await call<{ total: number; returned: number }>(dir, 'get_search_candidates', { searchId, limit: 1, offset: 1 });
  assert.deepEqual([paged.total, paged.returned], [2, 1]);
  await assert.rejects(call(dir, 'get_search_candidates', { searchId, limit: 0 }), /1至100/);
  await assert.rejects(call(dir, 'get_search_candidates', { searchId, limit: 101 }), /1至100/);
  await assert.rejects(call(dir, 'get_search_candidates', {}), /searchId/);
  await assert.rejects(call(dir, 'judge_search_candidates', { searchId, items: [] }), /1至50/);
  await assert.rejects(call(dir, 'judge_search_candidates', { searchId,
    items: [{ identity: 'doi:10.1234/a', verdict: 'maybe', reason: 'x' }] }), /included/);
});

test('进度报告各来源已查页和下一个未查页', async t => {
  const dir = await root(t);
  round(dir, 'openalex', 1, []);
  round(dir, 'openalex', 3, []);
  const progress = libraryDbSync<{ terms: Array<{ source: string; pages: number; lastPage: number; nextPage: number }> }>(
    dir, 'discovery.progress', { scope: [chat.id, searchId] });
  const openalex = progress.terms.find(t => t.source === 'openalex');
  assert.deepEqual([openalex?.pages, openalex?.lastPage, openalex?.nextPage], [2, 3, 2]);
});

test('旧版候选池表在首次使用时重建，不因旧行重复导出', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'discovery-migrate-'));
  seed(dir, 'catalog', { records: [] });
  const file = path.join(dir, '.zhiyue/data/library.sqlite');
  const legacy = new DatabaseSync(file);
  legacy.exec(`CREATE TABLE discovery_pool (chat TEXT,search TEXT,identity TEXT,source TEXT,page INTEGER,
    term TEXT,candidate TEXT NOT NULL,judgment TEXT,at TEXT NOT NULL,PRIMARY KEY(chat,search,identity));
    CREATE TABLE discovery_rounds (chat TEXT,search TEXT,term TEXT,source TEXT,page INTEGER,candidates INTEGER NOT NULL,
    inLibrary INTEGER NOT NULL,repeated INTEGER NOT NULL,next INTEGER,at TEXT NOT NULL,
    PRIMARY KEY(chat,search,term,source,page));
    INSERT INTO discovery_pool VALUES ('chat-1','${searchId}','doi:10.1234/paper','openalex',1,'term-1',
    '${JSON.stringify(paper()).replaceAll("'", "''")}',NULL,'2026-01-01T00:00:00Z');`);
  legacy.close();
  const listed = await call<{ total: number }>(dir, 'get_search_candidates', { searchId });
  assert.equal(listed.total, 0, '旧行按未发布数据处理，重建后清空');
  const db = new DatabaseSync(file);
  await dispose(t, dir, () => db.close());
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name='discovery_keys'").get());
});
