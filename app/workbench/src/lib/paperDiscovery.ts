import { createHash, randomUUID } from 'node:crypto';
import { libraryDb } from './libraryDb.js';
import { paperDoi } from '../../shared/publication.js';
import { arxivPage } from './arxivDiscovery.js';
import { scholarPage, ScholarQuotaError } from './scholarDiscovery.js';

export type SearchSource = 'openalex' | 'crossref' | 'arxiv' | 'google_scholar';
type Metadata = 'openalex' | 'crossref';
type Paper = Record<string, unknown> & { title: string; doi: string; authors: string[]; year: number | null; url: string };
interface Page { candidates: Paper[]; scanned: number; more?: boolean; filters?: Record<string, unknown> }
interface Filtered { kept: Paper[]; inLibrary: number; repeated: number; uncertain: number }
interface Progress { terms: unknown[]; saved: number; unjudged: number; judged: number }

export const SEARCH_PAGE_SIZE = 20;
export const SEARCH_MAX_PAGE = 800;
const object = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v)
  ? v as Record<string, unknown> : {};
const list = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
const clean = (v: unknown, max: number): string => typeof v === 'string'
  ? v.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '';

function checkYear(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1000 || value > 2999) {
    throw new Error('年份须为四位整数。');
  }
  return value;
}

function abstractFromIndex(index: unknown): string {
  const words: string[] = [];
  for (const [word, positions] of Object.entries(object(index))) {
    for (const pos of list(positions)) {
      if (typeof pos === 'number' && Number.isInteger(pos) && pos >= 0 && pos < 1600) words[pos] = word;
    }
  }
  return clean(words.join(' '), 3000);
}

function metadataCandidate(item: unknown, source: Metadata): Paper | null {
  const work = object(item);
  const alex = source === 'openalex';
  const doi = paperDoi(alex ? work.doi : work.DOI);
  const id = typeof work.id === 'string' && /^https:\/\/openalex\.org\/W\d+$/.test(work.id) ? work.id : '';
  const url = doi ? `https://doi.org/${doi}` : id;
  const title = clean(alex ? work.display_name : list(work.title)[0], 700);
  if (!title || !url) return null;
  const authors = alex ? list(work.authorships).map(a => clean(object(object(a).author).display_name, 140))
    : list(work.author).map(a => [clean(object(a).given, 80), clean(object(a).family, 80)].filter(Boolean).join(' '));
  const published = alex ? work.publication_year : list(list(object(work.published ?? work.issued)['date-parts'])[0])[0];
  return { title, doi, url, authors: authors.filter(Boolean).slice(0, 8),
    year: typeof published === 'number' && Number.isInteger(published) ? published : null,
    venue: clean(alex ? object(object(work.primary_location).source).display_name : list(work['container-title'])[0], 240),
    type: clean(work.type, 80), abstract: alex ? abstractFromIndex(work.abstract_inverted_index) : clean(work.abstract, 3000) };
}

const identityKeys = (p: Paper): string[] => [`url:${p.url}`, ...(p.doi ? [`doi:${p.doi}`] : []),
  ...(typeof p.arxivId === 'string' ? [`arxiv:${p.arxivId}`] : [])];

/** 与候选池主记录保持一致：优先 DOI，其次 arXiv 编号，最后链接。 */
export function identityOf(keys: string[], paper: Record<string, unknown>): string {
  for (const prefix of ['doi:', 'arxiv:', 'url:']) {
    const found = keys.find(key => key.startsWith(prefix) && key.length > prefix.length);
    if (found) return found;
  }
  const title = String(paper.title ?? '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  return title ? `title:${title}` : '';
}

export interface SearchResult {
  searchId: string; source: SearchSource; switchedFrom?: string; page: number; nextPage: number | null;
  scanned: number; inLibrary: number; repeated: number; uncertainIdentity: number; progress: Progress;
  filters?: Record<string, unknown>; candidates: Array<Paper & { identity: string }>;
}

/** 每页 20 条；Scholar 缺摘要时补查，额度耗尽时从备用来源未查过的页接续。 */
export async function discoverPapers(root: string, chatId: string, args: Record<string, unknown>,
  request = fetch): Promise<SearchResult> {
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  if (query.length < 2 || query.length > 300) throw new Error('检索词须为 2 至 300 个字符。');
  const preferred = (args.source ?? (process.env.SERPAPI_API_KEY?.trim() ? 'google_scholar' : 'openalex')) as SearchSource;
  if (!['openalex', 'crossref', 'arxiv', 'google_scholar'].includes(preferred)) throw new Error('请选择有效的书目来源。');
  if (preferred !== 'arxiv' && ['category', 'submittedFrom', 'submittedTo'].some(k => args[k] !== undefined)) {
    throw new Error('学科分类和具体提交日期适用于 arXiv 来源。');
  }
  const page = args.page ?? 1;
  if (typeof page !== 'number' || !Number.isInteger(page) || page < 1 || page > SEARCH_MAX_PAGE) {
    throw new Error(`页号须为 1 至 ${SEARCH_MAX_PAGE}。`);
  }
  const searchId = args.searchId ?? randomUUID();
  if (typeof searchId !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(searchId)) {
    throw new Error('继续检索时请使用上次返回的 searchId。');
  }
  const from = checkYear(args.fromYear), to = checkYear(args.toYear);
  if (from && to && from > to) throw new Error('起始年份不能晚于截止年份。');
  const scope = [chatId, searchId];
  const term = createHash('sha256').update(JSON.stringify([query, from, to])).digest('hex').slice(0, 16);
  // 进度报告要能看出是哪条检索式，哈希之外一并保存原文。
  const termLabel = { query, fromYear: from ?? null, toYear: to ?? null };
  let source: SearchSource = preferred, actual = page, switched = false, result: Page | undefined;
  if (source === 'google_scholar') {
    try {
      result = await scholarPage(process.env.SERPAPI_API_KEY?.trim() ?? '', query, page, SEARCH_PAGE_SIZE, from, to, request);
    } catch (error) {
      if (!(error instanceof ScholarQuotaError)) throw error;
      for (const fallback of ['openalex', 'crossref'] as Metadata[]) {
        actual = await libraryDb<number>(root, 'discovery.next', { scope, term, source: fallback });
        try {
          result = await metadataPage(fallback, query, actual, from, to, request);
          source = fallback;
          switched = true;
          break;
        } catch { /* 下一个备用来源。 */ }
      }
      if (!switched) throw new Error('Google Scholar 额度不足，备用来源也未能返回结果。');
    }
  } else {
    result = source === 'arxiv'
      ? await arxivPage(root, args, query, page, SEARCH_PAGE_SIZE, from, to, request) as unknown as Page
      : await metadataPage(source, query, page, from, to, request);
  }
  let pageResult: Page = result as Page;
  // 不论当前来源，缺摘要的候选都按 DOI 批量补查；补不到时保留检索片段并标出来源。
  pageResult = { ...pageResult, candidates: await hydrateAbstracts(pageResult.candidates, request) };
  // 年份未知的候选保留并标注，不静默丢弃；已知超出范围的才排除。
  pageResult = { ...pageResult, candidates: pageResult.candidates.filter(p =>
    (!from || p.year === null || p.year === undefined || p.year >= from) &&
    (!to || p.year === null || p.year === undefined || p.year <= to)
  ).map(p => (from || to) && (p.year === null || p.year === undefined)
    ? { ...p, yearNote: '年份未识别，未按年份范围筛选' } : p) };
  const filtered = await libraryDb<{ candidates: Paper[]; inLibrary: number; repeated: number; uncertain: number }>(
    root, 'discovery.filter', {
      scope, candidates: pageResult.candidates.map(value => ({ value, keys: identityKeys(value) })),
    });
  const kept = filtered.candidates;
  const next = source === 'google_scholar' ? (pageResult.more ? actual + 1 : null)
    : (pageResult.more ?? pageResult.scanned >= SEARCH_PAGE_SIZE) && actual < SEARCH_MAX_PAGE ? actual + 1 : null;
  const saved = await libraryDb<Progress>(root, 'discovery.round', {
    scope, term,
    candidates: kept.map(value => ({ keys: identityKeys(value), value: { ...value, source, page: actual } })),
    page: { term, label: termLabel, source, page: actual, scanned: pageResult.scanned, inLibrary: filtered.inLibrary,
      repeated: filtered.repeated, next },
  });
  return { searchId, source, ...(switched && { switchedFrom: 'google_scholar' }), page: actual, nextPage: next,
    scanned: pageResult.scanned, inLibrary: filtered.inLibrary, repeated: filtered.repeated,
    uncertainIdentity: filtered.uncertain, progress: saved, ...(pageResult.filters && { filters: pageResult.filters }),
    // 候选带 identity 时模型可直接引用，无需自己拼去重键。
    candidates: kept.map(value => ({ ...value, identity: identityOf(identityKeys(value), value) })) };
}

async function hydrateAbstracts(candidates: Paper[], request: typeof fetch): Promise<Paper[]> {
  const dois = candidates.filter(p => !p.abstract && p.doi).map(p => p.doi).slice(0, 50);
  if (!dois.length) return candidates;
  const url = new URL('https://api.openalex.org/works');
  url.searchParams.set('filter', `doi:${dois.join('|')}`);
  url.searchParams.set('per_page', String(dois.length));
  url.searchParams.set('select', 'doi,abstract_inverted_index');
  if (process.env.OPENALEX_API_KEY) url.searchParams.set('api_key', process.env.OPENALEX_API_KEY);
  const summaries = new Map<string, string>();
  try {
    const res = await request(url, { signal: AbortSignal.timeout(15_000), redirect: 'error' });
    if (res.ok) {
      for (const row of list(object(await res.json()).results)) {
        const work = object(row), doi = paperDoi(work.doi);
        const summary = abstractFromIndex(work.abstract_inverted_index);
        if (doi && summary) summaries.set(doi, summary);
      }
    }
  } catch { /* 补摘要失败时保留检索片段，不拦下本页。 */ }
  return candidates.map(p => p.abstract ? p : summaries.has(p.doi)
    ? { ...p, abstract: summaries.get(p.doi), evidence: '摘要来自 OpenAlex' }
    : { ...p, evidence: '仅搜索引擎片段，未取得摘要' });
}

async function metadataPage(source: Metadata, query: string, page: number,
  from: number | undefined, to: number | undefined, request: typeof fetch): Promise<Page> {
  const alex = source === 'openalex';
  const url = new URL(alex ? 'https://api.openalex.org/works' : 'https://api.crossref.org/works');
  const params = url.searchParams;
  params.set(alex ? 'search' : 'query.bibliographic', query);
  params.set(alex ? 'per_page' : 'rows', String(SEARCH_PAGE_SIZE));
  params.set(alex ? 'page' : 'offset', String(alex ? page : (page - 1) * SEARCH_PAGE_SIZE));
  params.set('select', alex ? 'id,display_name,doi,publication_year,authorships,primary_location,type,abstract_inverted_index'
    : 'title,DOI,published,author,container-title,type,abstract');
  const filters = [from && `${alex ? 'from_publication_date' : 'from-pub-date'}:${from}-01-01`,
    to && `${alex ? 'to_publication_date' : 'until-pub-date'}:${to}-12-31`].filter(Boolean);
  if (filters.length) params.set('filter', filters.join(','));
  if (alex && process.env.OPENALEX_API_KEY) params.set('api_key', process.env.OPENALEX_API_KEY);
  let response: Response;
  try { response = await request(url, { signal: AbortSignal.timeout(20_000), redirect: 'error' }); }
  catch { throw new Error(`${source} 连接失败或超时，可换用另一个来源继续检索。`); }
  if (!response.ok) throw new Error(`${source} 检索失败（HTTP ${response.status}），可换用另一个来源。`);
  const body = object(await response.json());
  const rows = alex ? body.results : object(body.message).items;
  if (!Array.isArray(rows)) throw new Error(`${source} 返回的书目列表格式异常。`);
  return { candidates: rows.slice(0, SEARCH_PAGE_SIZE).map(row => metadataCandidate(row, source)).filter(p => p !== null),
    scanned: rows.length };
}
