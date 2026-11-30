import { createHash } from 'node:crypto';
import { paperDoi } from '../../shared/publication.js';

/** SerpApi 将小时限流和账户额度耗尽都表示为 429，按响应提示暂缓同一密钥的请求。 */
let paused: { fingerprint: string; until: number } | undefined;
export class ScholarQuotaError extends Error {}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function clean(value: unknown, max: number): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';
}
function publicLink(value: unknown): URL | undefined {
  if (typeof value !== 'string' || value.length > 6000 || !URL.canParse(value)) return;
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      /(^|\.)serpapi\.com$/i.test(url.hostname) || url.searchParams.has('api_key')) return;
  return url;
}
function parseResult(value: unknown) {
  const item = record(value);
  const title = clean(item.title, 700);
  const link = publicLink(item.link);
  if (!title || !link) return null;
  const info = record(item.publication_info);
  const summary = clean(info.summary, 500);
  const year = summary.match(/\b(?:18|19|20)\d{2}\b/);
  let doi = '';
  try {
    const path = decodeURIComponent(link.pathname);
    const match = path.match(/(?:^\/|\/doi\/(?:abs\/|full\/|pdf\/)?)(10\.\d{4,9}\/.+)$/i);
    if (match) doi = paperDoi(match[1]);
  } catch { /* 畸形转义只影响 DOI 识别，仍可按书目信息查重。 */ }
  const authors = Array.isArray(info.authors) ? info.authors.map(a => clean(record(a).name, 140)).filter(Boolean) : [];
  const cluster = record(record(item.inline_links).versions).cluster_id;
  return { title, doi, url: link.href, year: year ? Number(year[0]) : null, authors: authors.slice(0, 8),
    venue: summary, type: clean(item.type, 80), abstract: '', snippet: clean(item.snippet, 1600),
    scholarCluster: typeof cluster === 'string' && /^\d{1,30}$/.test(cluster) ? cluster : '' };
}

export async function scholarPage(key: string, query: string, page: number, size: number,
  from: number | undefined, to: number | undefined, request: typeof fetch) {
  const fingerprint = createHash('sha256').update(key).digest('hex');
  if (paused?.fingerprint === fingerprint && paused.until > Date.now()) {
    throw new ScholarQuotaError('Google Scholar 搜索额度暂不可用');
  }
  const url = new URL('https://serpapi.com/search.json');
  url.search = new URLSearchParams({ engine: 'google_scholar', q: query, start: String((page - 1) * size),
    num: String(size), api_key: key }).toString();
  if (from) url.searchParams.set('as_ylo', String(from));
  if (to) url.searchParams.set('as_yhi', String(to));
  let res: Response;
  try { res = await request(url, { signal: AbortSignal.timeout(20_000), redirect: 'error' }); }
  catch { throw new Error('SerpApi 连接超时或失败。'); }
  const body = record(await res.json().catch(() => null));
  const message = clean(body.error, 1000);
  if (res.status === 429 || res.status === 402 || /run out of searches|no searches left|exceeded.*quota|rate limit/i.test(message)) {
    const seconds = Number(res.headers.get('retry-after'));
    const cooldown = seconds > 0 ? seconds : /out of searches|no searches left|quota/i.test(message) ? 3600 : 60;
    paused = { fingerprint, until: Date.now() + Math.min(86400, cooldown) * 1000 };
    throw new ScholarQuotaError('SerpApi 配额或请求频率到达上限');
  }
  // 响应和请求 URL 可能含密钥，仅报告供应商与状态码。
  if (!res.ok) throw new Error(`SerpApi 检索失败（HTTP ${res.status}）。`);
  const noResults = /hasn.t returned any results|no results found/i.test(message);
  if ((!Array.isArray(body.organic_results) && !noResults) || (message && !noResults)) {
    throw new Error('SerpApi 未返回有效的 Scholar 结果。');
  }
  const rows = Array.isArray(body.organic_results) ? body.organic_results.slice(0, size) : [];
  const candidates = rows.map(parseResult).filter(c => c !== null)
    .filter(c => (!from || c.year !== null && c.year >= from) && (!to || c.year !== null && c.year <= to));
  const more = Boolean(record(body.serpapi_pagination).next || record(body.serpapi_pagination).next_link);
  return { candidates, scanned: rows.length, total: undefined, filters: undefined, more };
}
