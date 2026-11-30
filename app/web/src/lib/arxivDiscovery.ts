import { setTimeout as delay } from 'node:timers/promises';
import { libraryDb } from './libraryDb.js';

interface ArxivCandidate {
  title: string; doi: string; url: string; authors: string[]; year: number; venue: string; type: string;
  abstract: string; arxivId: string; version: string; submitted: string; categories: string[];
}

function date(value: unknown, fallback?: string): string | undefined {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) ||
      new Date(value).toISOString().slice(0, 10) !== value) throw new Error('提交日期须为有效的 YYYY-MM-DD。');
  return value;
}

// 公开接口要求单连接。不同会话共享队列，读取完响应后再间隔三秒发起下一次请求。
let queue: Promise<void> = Promise.resolve();
let nextRequest = 0;
async function feed(url: URL, request: typeof fetch): Promise<string> {
  const pending = queue.then(async () => {
    await delay(Math.max(0, nextRequest - Date.now()));
    try {
      const res = await request(url, { signal: AbortSignal.timeout(25_000), redirect: 'error' });
      if (!res.ok) throw new Error(`arXiv 检索失败（HTTP ${res.status}）。`);
      const reader = res.body?.getReader();
      if (!reader) throw new Error('arXiv 返回了空响应。');
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 2_000_000) { await reader.cancel(); throw new Error('arXiv 响应超出大小限制。'); }
        chunks.push(value);
      }
      return Buffer.concat(chunks).toString('utf8');
    } catch (error) {
      if (error instanceof TypeError || (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name))) {
        throw new Error('arXiv 连接失败或读取超时，请稍后用相同页号重试。', { cause: error });
      }
      throw error;
    } finally { nextRequest = Date.now() + 3000; }
  });
  queue = pending.then(() => {}, () => {});
  return pending;
}

export async function arxivPage(root: string, args: Record<string, unknown>, query: string, page: number,
  size: number, from: number | undefined, to: number | undefined, request: typeof fetch) {
  const category = args.category;
  if (category !== undefined && (typeof category !== 'string' || !/^[a-z][a-z0-9-]{0,24}(\.[A-Za-z-]{1,20})?$/.test(category))) {
    throw new Error('请填写 arXiv 学科代码，例如 cs.SD 或 eess.AS。');
  }
  const since = date(args.submittedFrom, from === undefined ? undefined : `${from}-01-01`);
  const until = date(args.submittedTo, to === undefined ? undefined : `${to}-12-31`);
  if ((since && until && since > until) || (since && from && Number(since.slice(0, 4)) < from) ||
      (until && to && Number(until.slice(0, 4)) > to)) throw new Error('提交日期与年份范围冲突。');
  const terms = query.match(/"[^"]+"|[^\s"]+/g) ?? [];
  const fields = terms.map(term => term.replace(/[^\p{L}\p{N}\s-]/gu, ' ').trim()).filter(Boolean)
    .map(term => `all:"${term}"`);
  if (!fields.length) throw new Error('请提供 arXiv 主题关键词。');
  if (category) fields.push(`cat:${category}`);
  if (since || until) {
    const low = (since ?? '1991-01-01').replaceAll('-', '');
    const high = (until ?? '2999-12-31').replaceAll('-', '');
    fields.push(`submittedDate:[${low}0000 TO ${high}2359]`);
  }
  const url = new URL('https://export.arxiv.org/api/query');
  url.search = new URLSearchParams({ search_query: fields.join(' AND '), start: String((page - 1) * size),
    max_results: String(size), sortBy: 'relevance', sortOrder: 'descending' }).toString();
  const xml = await feed(url, request);
  const result = await libraryDb<{ candidates: ArxivCandidate[]; total: number; scanned: number }>(root,
    'discovery.arxiv', { xml });
  return { ...result, candidates: result.candidates.filter(p => (!category || p.categories.includes(category)) &&
    (!since || p.submitted >= since) && (!until || p.submitted <= until)), more: result.scanned >= size,
    filters: { category, submittedFrom: since, submittedTo: until } };
}
