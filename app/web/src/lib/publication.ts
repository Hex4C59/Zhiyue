import { paperDoi, type Publication } from '../../shared/publication.js';
import { statusError } from './errors.js';

const text = (value: unknown): string => typeof value === 'string' ? value.trim() : '';
const count = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

export interface PublicationCandidate {
  source: 'crossref' | 'openalex';
  /** Crossref 的 DOI，或 OpenAlex 的 work 编号；写回时用它重新核对。 */
  key: string;
  doi: string;
  title: string;
  authors: string[];
  year: string;
  venue: string;
}

function publication(value: Record<string, unknown>, doi: string, source: 'crossref' | 'openalex'): Publication {
  const year = (value.issued as Record<string, unknown> | undefined)?.['date-parts'] as unknown[] | undefined;
  const first = (year?.[0] as unknown[] | undefined)?.[0];
  return {
    doi, title: text((value.title as string[] | undefined)?.[0]),
    venue: text((value['container-title'] as string[] | undefined)?.[0])
      || text((value.event as Record<string, unknown> | undefined)?.name),
    authors: authorsOf(value), year: Number.isInteger(first) ? String(first) : '',
    volume: text(value.volume), issue: text(value.issue),
    pages: text(value.page) || text(value['article-number']),
    citedBy: count(value['is-referenced-by-count']), references: count(value['reference-count']),
    checkedAt: new Date().toISOString(), source,
  };
}

function authorsOf(record: Record<string, unknown>): string[] {
  if (!Array.isArray(record.author)) return [];
  return record.author.flatMap((author: Record<string, unknown> | null) => {
    const name = text(author?.name) || [text(author?.given), text(author?.family)].filter(Boolean).join(' ');
    return name ? [name] : [];
  });
}

const normalize = (value: string): string =>
  value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/** 题名相似度：规范化后比较，允许副标题或标点差异。 */
function similar(left: string, right: string): boolean {
  const a = normalize(left);
  const b = normalize(right);
  if (!a || !b) return false;
  if (a === b) return true;
  const [long, short] = a.length >= b.length ? [a, b] : [b, a];
  return short.length >= 24 && long.includes(short);
}

async function fetchJson(url: string, request: typeof fetch, label: string): Promise<unknown> {
  let response: Response;
  try {
    response = await request(url, {
      signal: AbortSignal.timeout(15_000), headers: { Accept: 'application/json', 'User-Agent': 'zhiyue/1.0' },
    });
  } catch {
    throw statusError(`暂时无法连接 ${label}，请稍后重试。`, 502);
  }
  if (response.status === 404) {
    const missing = statusError(`${label} 尚未收录此记录。`, 404);
    throw missing;
  }
  if (!response.ok) throw statusError(`${label} 查询失败（HTTP ${response.status}），请稍后重试。`, 502);
  return response.json();
}

/**
 * 来源记录缺少 DOI 时按题名和作者查出版信息。Crossref 命中 DOI 优先，OpenAlex 补充
 * 会议或期刊登记（部分 IEEE 会议论文只有 OpenAlex 记录），两者都只返回足够相似的候选，
 * 由用户确认后再写回来源记录。
 */
export async function searchPublication(
  { title, authors, year }: { title: unknown; authors?: unknown; year?: unknown },
  request = fetch,
): Promise<PublicationCandidate[]> {
  const name = text(title);
  if (name.length < 8) throw statusError('题名过短，无法按题名查询。', 400);
  const author = Array.isArray(authors) ? text(authors[0]) : '';
  const published = /^\d{4}$/.test(text(year)) ? text(year) : '';
  const surname = author.split(/\s+/).slice(-1)[0] ?? author;
  const found: PublicationCandidate[] = [];
  const seen = new Set<string>();

  const crossref = new URLSearchParams({ 'query.bibliographic': name, rows: '8' });
  if (surname) crossref.set('query.author', surname);
  if (published) crossref.set('filter', `from-pub-date:${published}-01-01,until-pub-date:${published}-12-31`);
  const body = await fetchJson(`https://api.crossref.org/works?${crossref.toString()}`, request, 'Crossref')
    .catch((error) => ({ message: { items: [], error } })) as {
      message?: { items?: unknown[] }; error?: Error;
    };
  const items = Array.isArray(body?.message?.items) ? body.message.items : [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const doi = paperDoi(record.DOI);
    const candidate = text((record.title as string[] | undefined)?.[0]);
    if (!doi || !similar(name, candidate) || seen.has(doi)) continue;
    seen.add(doi);
    const info = publication(record, doi, 'crossref');
    found.push({
      source: 'crossref', key: doi, doi, title: info.title, authors: info.authors,
      year: info.year, venue: info.venue,
    });
  }

  // OpenAlex 只用于缺 DOI 的旧会议或期刊论文；失败时保留 Crossref 结果。
  const openalex = new URLSearchParams({ search: name, per_page: '8' });
  if (published) openalex.set('filter', `from_publication_date:${published}-01-01,to_publication_date:${published}-12-31`);
  const works = await fetchJson(`https://api.openalex.org/works?${openalex.toString()}`, request, 'OpenAlex')
    .catch(() => null) as { results?: unknown[] } | null;
  for (const item of Array.isArray(works?.results) ? works.results : []) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const id = text(record.id).replace(/^https:\/\/openalex\.org\//, '');
    const candidate = text(record.title) || text(record.display_name);
    if (!id || !similar(name, candidate)) continue;
    const doi = paperDoi(record.doi);
    if (doi && seen.has(doi)) continue;
    if (doi) seen.add(doi);
    const source = (record.primary_location as Record<string, unknown> | undefined)?.source as
      Record<string, unknown> | undefined;
    const authorships = Array.isArray(record.authorships) ? record.authorships : [];
    found.push({
      source: 'openalex', key: id, doi,
      title: candidate,
      authors: authorships.flatMap((entry) => {
        const display = text((entry as Record<string, unknown>)?.author &&
          ((entry as Record<string, Record<string, unknown>>).author.display_name));
        return display ? [display] : [];
      }),
      year: Number.isInteger(record.publication_year) ? String(record.publication_year) : '',
      venue: text(source?.display_name),
    });
  }
  return found.slice(0, 8);
}

/** 按候选重新取回快照，避免直接采信前端提交的字段。 */
export async function publicationFor(
  candidate: { source: unknown; key: unknown },
  request = fetch,
): Promise<Publication> {
  const source = candidate.source === 'openalex' ? 'openalex' : 'crossref';
  const key = text(candidate.key);
  if (source === 'openalex') {
    if (!/^W\d+$/.test(key)) throw statusError('OpenAlex 记录编号无效。', 400);
    const record = await fetchJson(`https://api.openalex.org/works/${key}`, request, 'OpenAlex') as
      Record<string, unknown>;
    const title = text(record.title) || text(record.display_name);
    const location = record.primary_location as Record<string, unknown> | undefined;
    const venue = text((location?.source as Record<string, unknown> | undefined)?.display_name);
    const authorships = Array.isArray(record.authorships) ? record.authorships : [];
    return {
      doi: paperDoi(record.doi), title, venue,
      authors: authorships.flatMap((entry) => {
        const display = text(((entry as Record<string, unknown>)?.author as Record<string, unknown> | undefined)
          ?.display_name);
        return display ? [display] : [];
      }),
      year: Number.isInteger(record.publication_year) ? String(record.publication_year) : '',
      volume: '', issue: '', pages: '', citedBy: null, references: null,
      checkedAt: new Date().toISOString(), source,
    };
  }
  return lookupPublication(paperDoi(key), request);
}

export async function lookupPublication(value: unknown, request = fetch): Promise<Publication> {
  const doi = paperDoi(value);
  if (!doi) throw statusError('请先在来源记录中补充 DOI。', 400);
  const body = await fetchJson(`https://api.crossref.org/works/${encodeURIComponent(doi)}`, request, 'Crossref')
    .catch((error) => {
      if ((error as { statusCode?: number }).statusCode === 404) {
        throw statusError('Crossref 尚未收录此 DOI。', 404);
      }
      throw error;
    }) as { message?: Record<string, unknown> };
  const record = body?.message;
  if (!record || paperDoi(record.DOI) !== doi) throw statusError('Crossref 返回的 DOI 与论文不符。', 502);
  return publication(record, doi, 'crossref');
}
