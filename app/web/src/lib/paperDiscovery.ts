import { scholarPage, ScholarQuotaError } from './scholarDiscovery.js';
import { arxivPage } from './arxivDiscovery.js';
import { createHash, randomUUID } from 'node:crypto';
import { libraryDb } from './libraryDb.js';
import { paperDoi } from '../../shared/publication.js';

type Source = 'openalex' | 'crossref';
const pageSize = 12;
const obj = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v)
  ? v as Record<string, unknown> : {};
const list = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
const text = (v: unknown, max: number) => typeof v === 'string'
  ? v.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '';

function year(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1000 || value > 2999) {
    throw new Error('年份须为四位整数。');
  }
  return value;
}

function abstractFromIndex(index: unknown): string {
  const words: string[] = [];
  for (const [word, positions] of Object.entries(obj(index))) {
    for (const pos of list(positions)) {
      if (typeof pos === 'number' && Number.isInteger(pos) && pos >= 0 && pos < 1600) words[pos] = word;
    }
  }
  return text(words.join(' '), 3000);
}

function candidate(item: unknown, source: Source) {
  const work = obj(item);
  const alex = source === 'openalex';
  const doi = paperDoi(alex ? work.doi : work.DOI);
  const id = typeof work.id === 'string' && /^https:\/\/openalex\.org\/W\d+$/.test(work.id) ? work.id : '';
  const url = doi ? `https://doi.org/${doi}` : id;
  const title = text(alex ? work.display_name : list(work.title)[0], 700);
  if (!title || !url) return null;
  const authors = alex ? list(work.authorships).map(a => text(obj(obj(a).author).display_name, 140))
    : list(work.author).map(a => [text(obj(a).given, 80), text(obj(a).family, 80)].filter(Boolean).join(' '));
  const date = obj(work.published ?? work.issued)['date-parts'];
  const published = alex ? work.publication_year : list(list(date)[0])[0];
  return { title, doi, url, authors: authors.filter(Boolean).slice(0, 8),
    year: typeof published === 'number' && Number.isInteger(published) ? published : null,
    venue: text(alex ? obj(obj(work.primary_location).source).display_name : list(work['container-title'])[0], 240),
    type: text(work.type, 80), abstract: alex ? abstractFromIndex(work.abstract_inverted_index) : text(work.abstract, 3000) };
}

interface Selection { indices: number[]; inLibrary: number; repeated: number; uncertain: number }

/** 只把检索词、年份和页号发给书目服务，归档身份与会话内去重均在本库事务中核对。 */
export async function discoverPapers(root: string, chatId: string, args: Record<string, unknown>, request = fetch) {
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  if (query.length < 2 || query.length > 300) throw new Error('检索词须为 2 至 300 个字符。');
  const key = process.env.SERPAPI_API_KEY?.trim();
  const preferred = args.source ?? (key ? 'google_scholar' : 'openalex');
  if (preferred !== 'openalex' && preferred !== 'crossref' && preferred !== 'arxiv' && preferred !== 'google_scholar') {
    throw new Error('请选择有效的书目来源。');
  }
  let source: Source | 'google_scholar' | 'arxiv' = preferred;
  let switched = false;
  if (source !== 'arxiv' && ['category','submittedFrom','submittedTo'].some(key => args[key] !== undefined)) {
    throw new Error('学科分类和具体提交日期适用于 arXiv 来源。');
  }
  const inputPage = args.page ?? 1;
  if (typeof inputPage !== 'number' || !Number.isInteger(inputPage) || inputPage < 1 || inputPage > 800) {
    throw new Error('页号须为 1 至 800。');
  }
  let page = inputPage;
  const searchId = args.searchId ?? randomUUID();
  if (typeof searchId !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(searchId)) {
    throw new Error('继续检索时请使用上次返回的 searchId。');
  }
  const from = year(args.fromYear), to = year(args.toYear);
  if (from && to && from > to) throw new Error('起始年份不能晚于截止年份。');
  let result;
  if (source === 'google_scholar') {
    try {
      if (!key) throw new Error('请为 Google Scholar 配置 SERPAPI_API_KEY。');
      result = await scholarPage(key, query, page, pageSize, from, to, request);
    } catch (error) {
      if (!(error instanceof ScholarQuotaError)) throw error;
      switched = true;
      page = 1;
      source = 'openalex';
      try { result = await metadataPage('openalex', query, page, from, to, request); }
      catch { source = 'crossref'; result = await metadataPage('crossref', query, page, from, to, request); }
    }
  } else {
    result = source === 'arxiv' ? await arxivPage(root, args, query, page, pageSize, from, to, request)
      : await metadataPage(source, query, page, from, to, request);
  }
  const { candidates, scanned, total, filters } = result;
  const pageKey = createHash('sha256').update(JSON.stringify([source, query, from, to, page, ...(filters ? [filters] : [])])).digest('hex');
  const identities = candidates.map(c => ({ title: c.title, doi: c.doi, url: c.url, authors: c.authors, year: c.year,
    ...('scholarCluster' in c && { scholarCluster: c.scholarCluster }) }));
  const selection = await libraryDb<Selection>(root, 'discovery.filter', { chatId, searchId, pageKey, identities });
  const more = 'more' in result ? result.more : scanned >= pageSize && (typeof total !== 'number' || page * pageSize < total);
  return { searchId, source, ...(switched && { switchedFrom: preferred }), query, fromYear: from, toYear: to, ...filters, page, nextPage: more && page < 800 ? page + 1 : null,
    scanned, inLibrary: selection.inLibrary, repeated: selection.repeated, uncertainIdentity: selection.uncertain,
    candidates: selection.indices.map(i => candidates[i]) };
}

async function metadataPage(source: Source, query: string, page: number,
  from: number | undefined, to: number | undefined, request: typeof fetch) {
  const alex = source === 'openalex';
  const url = new URL(alex ? 'https://api.openalex.org/works' : 'https://api.crossref.org/works');
  const params = url.searchParams;
  params.set(alex ? 'search' : 'query.bibliographic', query);
  params.set(alex ? 'per_page' : 'rows', String(pageSize));
  params.set(alex ? 'page' : 'offset', String(alex ? page : (page - 1) * pageSize));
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
  const body = obj(await response.json());
  const rows = alex ? body.results : obj(body.message).items;
  if (!Array.isArray(rows)) throw new Error(`${source} 返回的书目列表格式异常。`);
  const total = alex ? obj(body.meta).count : obj(body.message)['total-results'];
  const candidates = rows.slice(0, pageSize).map(row => candidate(row, source)).filter(c => c !== null)
    .filter(c => (!from || c.year !== null && c.year >= from) && (!to || c.year !== null && c.year <= to));
  return { candidates, scanned: rows.length, total, filters: undefined };
}
