import { appPaths } from './appPaths.js';
import { libraryDb } from './libraryDb.js';
import { paperDoi } from '../../shared/publication.js';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolveMineruCommand } from './pdfTranslation.js';
import { resolvePython } from './python.js';

const execFileAsync = promisify(execFile);

interface Stored { abstract: string; source: string; fetched: string }
export interface BackfillResult {
  requested: number; found: number; missing: string[]; remaining: number;
  errors: string[]; fromPdf: number; fromOcr: number; pdfSkipped: number;
}

const clean = (value: unknown): string => typeof value === 'string'
  ? value.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 4000) : '';

/** OpenAlex 把摘要存成词位映射，按位置还原成正文。 */
export function abstractFromIndex(index: unknown): string {
  if (!index || typeof index !== 'object') return '';
  const words: string[] = [];
  for (const [word, positions] of Object.entries(index as Record<string, unknown>)) {
    if (!Array.isArray(positions)) continue;
    for (const pos of positions) {
      if (typeof pos === 'number' && Number.isInteger(pos) && pos >= 0 && pos < 1600) words[pos] = word;
    }
  }
  return clean(words.join(' '));
}

async function resolve<T>(promise: Promise<T>): Promise<T | undefined> {
  try { return await promise; } catch { return undefined; }
}

/** 并发上限受控，避免对书目服务形成突发请求。 */
async function mapLimit<T, R>(items: T[], limit: number, run: (item: T) => Promise<R>): Promise<Array<R | undefined>> {
  const results: Array<R | undefined> = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await resolve(run(items[index] as T));
    }
  });
  await Promise.all(workers);
  return results;
}

async function openalexBatch(dois: string[], request: typeof fetch, key?: string): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const url = new URL('https://api.openalex.org/works');
  url.searchParams.set('filter', `doi:${dois.join('|')}`);
  url.searchParams.set('per_page', String(Math.min(50, dois.length)));
  url.searchParams.set('select', 'doi,abstract_inverted_index');
  if (key) url.searchParams.set('api_key', key);
  const res = await request(url, { signal: AbortSignal.timeout(20_000), redirect: 'error' });
  if (!res.ok) throw new Error(`OpenAlex 返回 HTTP ${res.status}`);
  const body = await res.json() as { results?: unknown };
  for (const row of Array.isArray(body.results) ? body.results : []) {
    const work = row as Record<string, unknown>;
    const doi = paperDoi(work.doi);
    const summary = abstractFromIndex(work.abstract_inverted_index);
    if (doi && summary.length >= 50) found.set(doi, summary);
  }
  return found;
}

async function crossrefOne(doi: string, request: typeof fetch): Promise<string> {
  const res = await request(`https://api.crossref.org/works/${encodeURIComponent(doi)}`,
    { signal: AbortSignal.timeout(15_000), headers: { Accept: 'application/json' }, redirect: 'error' });
  if (!res.ok) throw new Error(`Crossref 返回 HTTP ${res.status}`);
  const body = await res.json() as { message?: { abstract?: unknown } };
  return clean(body.message?.abstract);
}

/**
 * 按 DOI 补齐库内缺摘要的文献。只写抓到的真实摘要；网络失败计入 missing，不写空值。
 * 不做后台常驻：由调用方（界面按钮或助手）显式触发。
 */
export async function backfillAbstracts(root: string, limit = 50, request = fetch): Promise<BackfillResult> {
  const size = Number.isInteger(limit) && limit >= 1 && limit <= 100 ? limit : 50;
  const catalog = await libraryDb<{ records?: Array<Record<string, unknown>> }>(root, 'catalog.read');
  const stored = await libraryDb<Record<string, Stored>>(root, 'abstracts.read');
  const known = new Set(Object.keys(stored).map((doi) => doi.toLowerCase()));
  // 无 DOI 的文献无法按书目服务查询，不计入 remaining，避免按钮永远显示未完成。
  const pending = (catalog.records ?? [])
    .map((record) => ({ id: String(record.literature_id ?? ''), doi: paperDoi(record.doi) }))
    .filter((item) => item.doi && !known.has(item.doi))
    .sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
  const batch = pending.slice(0, size);
  const errors: string[] = [];
  if (!batch.length) return { requested: 0, found: 0, missing: [], remaining: 0, fromPdf: 0, fromOcr: 0, pdfSkipped: 0, errors };

  const dois = batch.map((item) => item.doi);
  const found = new Map<string, { abstract: string; source: string }>();
  for (let i = 0; i < dois.length; i += 50) {
    const slice = dois.slice(i, i + 50);
    try {
      const results = await openalexBatch(slice, request, process.env.OPENALEX_API_KEY);
      for (const [doi, abstract] of results) found.set(doi, { abstract, source: 'openalex' });
    } catch (error) {
      errors.push((error as Error).message);
    }
  }
  const rest = dois.filter((doi) => !found.has(doi));
  const fetched = await mapLimit(rest, 4, async (doi) => ({ doi, abstract: await crossrefOne(doi, request) }));
  for (const item of fetched) {
    if (item && item.abstract.length >= 50) found.set(item.doi, { abstract: item.abstract, source: 'crossref' });
  }

  // 本地抽取兑底：先文字层；扫描件才走 MinerU OCR。并发 2，单篇超时 200 秒（含模型首载）。
  const remainingDois = dois.filter((doi) => !found.has(doi));
  const mineru = resolveMineruCommand();
  const mineruAvailable = existsSync(mineru);
  if (!mineruAvailable && remainingDois.length) {
    errors.push('未找到 MinerU，已跳过扫描件');
  }
  const extracted = await mapLimit(remainingDois, 2, async (doi) => {
    try {
      const paper = catalog.records?.find((r) => paperDoi(r.doi) === doi);
      if (!paper || typeof paper.file !== 'string') return null;
      const file = path.join(root, paper.file);
      const script = path.join(appPaths().pythonDir, 'pdf_abstract.py');
      const args = [script, file];
      if (mineruAvailable) args.push('--mineru', mineru);
      const { stdout } = await execFileAsync(resolvePython(), args,
        { timeout: 200_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, encoding: 'utf8',
          env: { ...process.env, PYTHONUTF8: '1', NO_COLOR: '1' } });
      const parsed = JSON.parse(stdout) as { status: string; abstract?: string; source?: string };
      if (parsed.status === 'ok' && parsed.abstract && parsed.abstract.length >= 50) {
        return { doi, abstract: parsed.abstract, source: parsed.source === 'ocr' ? 'ocr' : 'pdf' };
      }
      return null;
    } catch {
      return null;
    }
  }).then((items) => items.filter(Boolean));
  for (const item of extracted) {
    if (item) found.set(item.doi, { abstract: item.abstract, source: item.source });
  }

  const items = [...found.entries()].map(([doi, value]) => ({ doi, abstract: value.abstract, source: value.source }));
  if (items.length) await libraryDb(root, 'abstracts.save', { items });
  const missing = dois.filter((doi) => !found.has(doi));
  const fromPdf = items.filter((item) => item.source === 'pdf').length;
  const fromOcr = items.filter((item) => item.source === 'ocr').length;
  const pdfSkipped = remainingDois.length - extracted.length;
  // 失败项仍缺摘要，计入剩余；成功项从待办中移除。
  return { requested: batch.length, found: items.length, missing,
    remaining: Math.max(0, pending.length - items.length), errors, fromPdf, fromOcr, pdfSkipped };
}
