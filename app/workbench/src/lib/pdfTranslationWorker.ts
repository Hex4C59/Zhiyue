import { createHash } from 'node:crypto';
import { libraryDb } from './libraryDb.js';
import { spawn } from 'node:child_process';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { statusError } from './errors.js';

export const PDF_TRANSLATION_REVISION = 'mineru-md-zh-CN-2';

export type MarkdownBlockKind = 'heading' | 'meta' | 'reference' | 'table' | 'math' | 'code' | 'image' | 'prose';

export interface MarkdownBlock {
  kind: MarkdownBlockKind;
  text: string;
}

export interface TranslationModel {
  id: string;
  maxOutputTokens?: number;
  fingerprint: string;
  complete(
    mode: 'paragraph' | 'batch',
    text: string,
    signal: AbortSignal,
    retry?: boolean,
    context?: string,
  ): Promise<string>;
}

export interface TranslationOutput {
  sections: number;
  images: number;
}

export interface TranslationWorkerOptions {
  python: string;
  mineru: string;
  script: string;
  source: string;
  work: string;
  sourceHash: string;
  model: TranslationModel;
  signal: AbortSignal;
  root: string;
  paperId: string;
  generation: string;
  beginTranslation?: () => Promise<void>;
  progress(percent: number, stage: string): void;
}

const MAX_BATCH_CHARS = 4800;
const MAX_BATCH_ITEMS = 8;
const CONCURRENCY = 2;

export function validTranslationOutput(value: unknown): value is TranslationOutput {
  if (!value || typeof value !== 'object') return false;
  const { sections, images } = value as Partial<TranslationOutput>;
  return typeof sections === 'number' && Number.isSafeInteger(sections) && sections >= 0 &&
    typeof images === 'number' && Number.isSafeInteger(images) && images >= 0;
}

const DOCVORTEX_PAGE_NOISE =
  /(?:<small>\s*)?<span\b[^>]*class="[^"]*docvortex-page-(?:header|footer|number|footnote)[^"]*"[^>]*>[\s\S]*?<\/span>(?:\s*<\/small>)?/gi;
const REFERENCES_HEADING = /^#{1,6}\s+(?:(?:\d+\.?|[IVX]+\.?)\s+)?(?:references|bibliography|works\s+cited)\s*$/i;
const POST_REFERENCES_HEADING =
  /^#{1,2}\s+(?:(?:appendix|appendices|supplementary|acknowledg|about\s+the\s+authors|biography)\b|[A-Z]\.\s+)/i;
const ABSTRACT_OR_KEYWORDS = /^(?:\*{0,2})(?:abstract|summary|keywords?|index\s+terms?)(?:\*{0,2})[\s.:—–-]/i;
const RUNNING_HEADER_AUTHOR = /^[A-Z][A-Za-z.'-]+(?:\s+[A-Z][A-Za-z.'-]+){0,3}\s+et\s+al\.?$/;

function normalizeHeadingLevel(line: string): string {
  const trimmed = line.trimEnd();
  const match = /^(#{2,3})\s+(\d+\.\d+(?:\.\d+)?)\.?(?:\s+(.*))$/.exec(trimmed);
  if (!match) return trimmed;
  const num = match[2] as string;
  const rest = match[3] as string;
  const depth = num.split('.').length;
  const hashes = depth >= 3 ? '####' : '###';
  return `${hashes} ${num}. ${rest}`;
}

function isRunningHeaderNoise(text: string): boolean {
  const single = text.trim();
  if (!single || single.includes('\n') || single.length > 80) return false;
  return RUNNING_HEADER_AUTHOR.test(single);
}

/**
 * 将 MinerU 输出的 Markdown 切分为结构块：
 * - 论文大标题与章节标题（heading）、头部作者/机构元信息（meta）、参考文献区（reference）、
 *   表格（table）、独立公式（math）、代码块（code）、纯图片（image）原样保留不翻译；
 * - 正文段落与图表说明（prose）送入模型翻译。
 */
export function splitMarkdownBlocks(source: string): MarkdownBlock[] {
  const cleaned = source.replace(DOCVORTEX_PAGE_NOISE, '').replace(/\r\n?/g, '\n');
  const lines = cleaned.split('\n');
  const blocks: MarkdownBlock[] = [];
  let prose: string[] = [];
  let inFrontMatter = false;
  let seenBodyHeading = false;
  let inReferences = false;

  const pushMeta = (text: string): void => {
    const prev = blocks[blocks.length - 1];
    // 合并被 PDF 换行拆断的作者名单行（上一行以逗号或 and 结尾）
    if (prev?.kind === 'meta' && /(?:,|(?:\s+and))\s*$/i.test(prev.text)) {
      prev.text = `${prev.text} ${text}`;
      return;
    }
    blocks.push({ kind: 'meta', text });
  };

  const flushProse = (): void => {
    const text = prose.join('\n').trim();
    prose = [];
    if (!text) return;
    if (inReferences) {
      blocks.push({ kind: 'reference', text });
      return;
    }
    if (inFrontMatter) {
      const plainLen = text.replace(/<[^>]+>/g, '').replace(/[*_`]/g, '').trim().length;
      if (ABSTRACT_OR_KEYWORDS.test(text) || plainLen > 420) {
        inFrontMatter = false;
      } else {
        pushMeta(text);
        return;
      }
    }
    if (isRunningHeaderNoise(text)) return;
    blocks.push({ kind: 'prose', text });
  };

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i] as string;
    const trimmed = rawLine.trim();

    if (!trimmed) {
      flushProse();
      continue;
    }

    // 1. 标题（论文大标题与所有章节标题均保留英文原文，并按编号深度规范 H2/H3/H4 层级）
    if (/^#{1,6}\s+/.test(trimmed)) {
      flushProse();
      const normalized = normalizeHeadingLevel(rawLine);
      if (/^#\s+/.test(normalized) && !seenBodyHeading && blocks.length === 0) {
        inFrontMatter = true;
      } else {
        inFrontMatter = false;
        seenBodyHeading = true;
      }
      if (REFERENCES_HEADING.test(normalized)) {
        inReferences = true;
      } else if (inReferences && POST_REFERENCES_HEADING.test(normalized)) {
        inReferences = false;
      }
      blocks.push({ kind: 'heading', text: normalized });
      continue;
    }

    // 2. 代码围栏
    const fence = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fence) {
      flushProse();
      const marker = fence[1] as string;
      const closeRe = new RegExp(`^\\s*${marker[0]}{${marker.length},}\\s*$`);
      const chunk = [rawLine];
      while (i + 1 < lines.length) {
        i++;
        chunk.push(lines[i] as string);
        if (closeRe.test(lines[i] as string)) break;
      }
      blocks.push({ kind: 'code', text: chunk.join('\n') });
      continue;
    }

    // 3. 独立块级公式 $$...$$ 或 \[...\]
    if (trimmed.startsWith('$$') || trimmed.startsWith('\\[')) {
      flushProse();
      const isDollar = trimmed.startsWith('$$');
      const closing = isDollar ? '$$' : '\\]';
      const rest = trimmed.slice(2);
      const chunk = [rawLine];
      if (!(rest.length > 0 && rest.endsWith(closing))) {
        while (i + 1 < lines.length) {
          i++;
          chunk.push(lines[i] as string);
          if ((lines[i] as string).trimEnd().endsWith(closing)) break;
        }
      }
      blocks.push({ kind: 'math', text: chunk.join('\n') });
      continue;
    }

    // 4. HTML 表格（MinerU 默认输出 <table>...</table>）
    if (/^<table\b/i.test(trimmed)) {
      flushProse();
      const chunk = [rawLine];
      if (!/<\/table>/i.test(trimmed)) {
        while (i + 1 < lines.length) {
          i++;
          chunk.push(lines[i] as string);
          if (/<\/table>/i.test(lines[i] as string)) break;
        }
      }
      blocks.push({ kind: 'table', text: chunk.join('\n') });
      continue;
    }

    // 5. Markdown 管道表格
    if (
      rawLine.includes('|') &&
      i + 1 < lines.length &&
      /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(lines[i + 1] as string)
    ) {
      flushProse();
      const chunk = [rawLine, lines[++i] as string];
      while (i + 1 < lines.length && (lines[i + 1] as string).includes('|') && (lines[i + 1] as string).trim()) {
        chunk.push(lines[++i] as string);
      }
      blocks.push({ kind: 'table', text: chunk.join('\n') });
      continue;
    }

    // 6. 独立图片行
    if (/^!\[[^\]]*\]\([^)]+\)$/.test(trimmed)) {
      flushProse();
      blocks.push({ kind: 'image', text: trimmed });
      continue;
    }

    // 将 MinerU 输出的 Unicode 列表符（如 − / •）转为标准 Markdown 列表
    const normalizedLine = rawLine.replace(/^([ \t]*)[•·▪●◦−]\s+(?=\S)/, '$1- ');
    prose.push(normalizedLine);
  }
  flushProse();
  return blocks;
}

function shouldTranslateProse(text: string): boolean {
  return /[A-Za-z]{2,}/.test(text);
}

function buildBatchPrompt(items: Array<{ id: number; text: string }>): string {
  const payload = items.map(({ id, text }) => ({ id, text }));
  return [
    'Translate each item in the following JSON array into Simplified Chinese.',
    'Return ONLY a JSON array of objects with the exact same `id` values and `output` string fields.',
    'Preserve all LaTeX formulas ($...$, $$...$$), Markdown syntax, citations, numbers, URLs, and image links.',
    '',
    JSON.stringify(payload),
  ].join('\n');
}

function parseBatchReply(expectedIds: number[], reply: string): Map<number, string> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(reply.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ''));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const seen = new Set<number>();
  const outputs = new Map<number, string>();
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const { id, output } = item;
    if (!expectedIds.includes(id)) continue;
    if (seen.has(id)) outputs.delete(id);
    else if (typeof output === 'string' && output.trim()) outputs.set(id, output.trim());
    seen.add(id);
  }
  return outputs;
}

function buildDocumentContext(blocks: MarkdownBlock[]): string | undefined {
  const title = blocks.find((b) => b.kind === 'heading' && /^#\s+/.test(b.text))?.text.replace(/^#\s+/, '').trim();
  const abstractBlock = blocks.find((b) => b.kind === 'prose' && ABSTRACT_OR_KEYWORDS.test(b.text))?.text.trim()
    ?? blocks.find((b) => b.kind === 'prose' && b.text.length >= 120)?.text.trim();
  const parts: string[] = [];
  if (title) parts.push(`Title: ${title.slice(0, 240)}`);
  if (abstractBlock) parts.push(`Excerpt: ${abstractBlock.slice(0, 700)}`);
  return parts.length ? parts.join('\n') : undefined;
}

export interface ParagraphProgress {
  saved: ReadonlyMap<number, string>;
  commit(parts: Array<[number, string]>): Promise<void>;
}

function stopRetry(error: unknown, signal: AbortSignal): void {
  signal.throwIfAborted();
  const e = error as { status?: number; statusCode?: number; message?: string; cause?: { status?: number } };
  if (e?.status === 429 || e?.statusCode === 429 || e?.cause?.status === 429 || /\b429\b|rate.limit/i.test(e?.message ?? '')) throw error;
}

async function translateSingle(
  text: string,
  model: TranslationModel,
  signal: AbortSignal,
  context?: string,
  onError?: (message: string) => void,
): Promise<string> {
  try {
    const reply = (await model.complete('paragraph', text, signal, false, context)).trim();
    signal.throwIfAborted();
    if (!reply || reply === text) throw new Error('模型未返回有效译段。');
    return reply;
  } catch (error) {
    stopRetry(error, signal);
    // 单段重试一次；仍失败时保留原文，不拖垮整篇翻译，同时记录具体错误供全篇失败时提示。
    try {
      const retry = await model.complete('paragraph', text, signal, true, context);
      signal.throwIfAborted();
      return retry.trim() || text;
    } catch (retryError) {
      stopRetry(retryError, signal);
      if (retryError instanceof Error && retryError.message) onError?.(retryError.message);
      return text;
    }
  }
}

export async function translateMarkdownBlocks(
  blocks: MarkdownBlock[],
  model: TranslationModel,
  signal: AbortSignal,
  onProgress?: (done: number, total: number) => void,
  checkpoint?: ParagraphProgress,
): Promise<{ markdown: string; translatedCount: number }> {
  const targets: Array<{ index: number; text: string }> = [];
  blocks.forEach((block, index) => {
    if (block.kind === 'prose' && shouldTranslateProse(block.text)) {
      targets.push({ index, text: block.text });
    }
  });

  if (!targets.length) {
    return { markdown: blocks.map((b) => b.text).join('\n\n') + '\n', translatedCount: 0 };
  }

  const docContext = buildDocumentContext(blocks);

  // 按字符与条数预算组装批次
  const batches: Array<Array<{ id: number; index: number; text: string }>> = [];
  let current: Array<{ id: number; index: number; text: string }> = [];
  let chars = 0;
  const charBudget = Math.min(MAX_BATCH_CHARS, Math.max(1, Math.floor((model.maxOutputTokens ?? 8192) * 0.85)));
  const results = blocks.map((b) => b.text);
  let completed = 0;
  let translatedCount = 0;
  for (const target of targets) {
    const saved = checkpoint?.saved.get(target.index);
    if (saved && saved !== target.text) {
      results[target.index] = saved;
      completed++;
      translatedCount++;
      continue;
    }
    if (current.length && (current.length >= MAX_BATCH_ITEMS || chars + target.text.length > charBudget)) {
      batches.push(current);
      current = [];
      chars = 0;
    }
    current.push({ id: current.length + 1, ...target });
    chars += target.text.length;
  }
  if (current.length) batches.push(current);

  if (completed) onProgress?.(completed, targets.length);
  let cursor = 0;
  let lastError = '';
  const recordError = (message: string): void => { if (message) lastError = message; };

  const processGroup = async (group: typeof current): Promise<void> => {
    signal.throwIfAborted();
    let outputs: Map<number, string> | null = null;
    if (group.length === 1) {
      const item = group[0]!;
      const output = await translateSingle(item.text, model, signal, docContext, recordError);
      outputs = new Map([[item.id, output]]);
    } else {
      try {
        const reply = await model.complete('batch', buildBatchPrompt(group), signal, false, docContext);
        outputs = parseBatchReply(group.map(({ id }) => id), reply);
      } catch (error) {
        stopRetry(error, signal);
        if (error instanceof Error) recordError(error.message);
      }
    }
    signal.throwIfAborted();
    const missing: typeof group = [];
    const accepted: Array<[number, string]> = [];
    for (const item of group) {
      const output = outputs?.get(item.id);
      if ((!output || output === item.text) && group.length > 1) { missing.push(item); continue; }
      if (output && output !== item.text) accepted.push([item.index, output]);
    }
    if (accepted.length) await checkpoint?.commit(accepted);
    for (const [index, output] of accepted) results[index] = output;
    translatedCount += accepted.length;
    completed += group.length - missing.length;
    onProgress?.(completed, targets.length);
    if (missing.length === group.length) {
      // 每次失败至少减半，两个子组复用同一个请求名额。
      const mid = Math.ceil(missing.length / 2);
      await processGroup(missing.slice(0, mid));
      await processGroup(missing.slice(mid));
    } else if (missing.length) await processGroup(missing);
  };
  let stopped = false;
  const runWorker = async (): Promise<void> => {
    try {
      while (!stopped && cursor < batches.length) await processGroup(batches[cursor++]!);
    } catch (error) { stopped = true; throw error; }
  };

  // 取消时先等所有已发起请求收尾，避免 Promise.all 提前拒绝后下一篇与残留请求重叠。
  const workers = await Promise.allSettled(
    Array.from({ length: Math.min(CONCURRENCY, batches.length) }, () => runWorker()),
  );
  const rejected = workers.find((result): result is PromiseRejectedResult => result.status === 'rejected');
  if (rejected) throw rejected.reason;
  signal.throwIfAborted();
  if (translatedCount === 0) {
    throw statusError(lastError || '模型未能返回有效中文译文，请检查模型配置后重试。', 502);
  }
  return { markdown: results.join('\n\n') + '\n', translatedCount };
}

async function runMineruParser(options: TranslationWorkerOptions): Promise<{ markdownPath: string; images: number; fingerprint: string }> {
  const { python, mineru, script, source, work, sourceHash, signal, progress } = options;
  signal.throwIfAborted();
  const child = spawn(
    python,
    [script, '--root', options.root, 'parse', '--source', source, '--work', work, '--source-hash', sourceHash, '--mineru', mineru],
    {
      shell: false, windowsHide: true, detached: process.platform !== 'win32', cwd: work,
      env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  child.stderr.resume();
  let spawnFailed = false;
  const exited = new Promise<number | null>((resolve) => {
    child.once('error', () => { spawnFailed = true; });
    child.once('close', resolve);
  });
  let stopping = false;
  const stop = (): void => {
    if (stopping || !child.pid || child.exitCode !== null || child.signalCode !== null) return;
    stopping = true;
    if (process.platform === 'win32') {
      const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/taskkill.exe');
      const killer = spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true, stdio: 'ignore', shell: false,
      });
      killer.once('error', () => child.kill());
      killer.once('exit', (code) => { if (code !== 0) child.kill(); });
    } else {
      try { process.kill(-child.pid, 'SIGKILL'); }
      catch { child.kill(); }
    }
  };
  const timeout = AbortSignal.timeout(20 * 60_000);
  const runSignal = AbortSignal.any([signal, timeout]);
  runSignal.addEventListener('abort', stop, { once: true });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let parsed: { markdownPath: string; images: number; fingerprint: string } | undefined;
  let workerError: string | undefined;
  try {
    for await (const line of lines) {
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (event.type === 'progress' && typeof event.percent === 'number' && typeof event.stage === 'string') {
        progress(Math.max(0, Math.min(30, event.percent)), event.stage);
      } else if (event.type === 'parsed' && typeof event.markdown === 'string' && typeof event.images === 'number') {
        if (typeof event.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(event.fingerprint)) {
          parsed = { markdownPath: event.markdown, images: event.images, fingerprint: event.fingerprint };
        }
      } else if (event.type === 'error' && typeof event.error === 'string') {
        workerError = event.error;
      }
    }
    const code = await exited;
    signal.throwIfAborted();
    if (timeout.aborted) throw statusError('MinerU 解析 PDF 超时，请重试。', 504);
    if (spawnFailed) throw statusError('无法启动 MinerU 解析环境，请检查配置。', 503);
    if (workerError) throw statusError(workerError, 422);
    if (code !== 0 || !parsed) throw statusError('MinerU 解析进程意外结束，请检查环境。', 500);
    return parsed;
  } finally {
    lines.close();
    stop();
    await exited;
    runSignal.removeEventListener('abort', stop);
  }
}

const digest = (text: string) => createHash('sha256').update(text).digest('hex');

async function paragraphCheckpoint(
  options: TranslationWorkerOptions, parser: string, markdown: string, blocks: MarkdownBlock[],
): Promise<ParagraphProgress> {
  const { root, generation, model, paperId, sourceHash } = options;
  const scope = digest(JSON.stringify([paperId, sourceHash, generation, parser, digest(markdown), model.fingerprint,
    PDF_TRANSLATION_REVISION, 'prompt-1/group-2']));
  const hashes = blocks.map(b => digest(b.text));
  const rows = await libraryDb<Array<[number, string, string]>>(root, 'translation.progress.read', { scope });
  const saved = new Map<number, string>();
  for (const [index, hash, text] of rows) {
    if (hashes[index] === hash && typeof text === 'string' && text.trim()) saved.set(index, text);
  }
  return { saved, commit: async parts => {
    await libraryDb(root, 'translation.progress.save', { scope, generation, paperId,
      parts: parts.map(([index, text]) => [index, hashes[index], text]) });
  } };
}

export async function runTranslationWorker(options: TranslationWorkerOptions): Promise<TranslationOutput> {
  const { work, model, signal, progress } = options;
  const parsed = await runMineruParser(options);
  signal.throwIfAborted();
  progress(32, '切分章节、公式与表格');
  const rawMarkdown = await readFile(parsed.markdownPath, 'utf8');
  const blocks = splitMarkdownBlocks(rawMarkdown);
  await options.beginTranslation?.();
  signal.throwIfAborted();
  progress(35, '翻译学术正文与图表标题');
  const checkpoint = await paragraphCheckpoint(options, parsed.fingerprint, rawMarkdown, blocks);
  const { markdown, translatedCount } = await translateMarkdownBlocks(blocks, model, signal, (done, total) => {
    const pct = total ? Math.round(35 + (done / total) * 60) : 95;
    progress(Math.min(95, pct), `翻译正文 (${done}/${total})`);
  }, checkpoint);
  signal.throwIfAborted();
  progress(97, '组装中文精读文稿与插图');
  const resultDir = path.join(work, 'result');
  await mkdir(resultDir, { recursive: true });
  await writeFile(path.join(resultDir, 'zh.md'), markdown, 'utf8');
  const parsedImages = path.join(path.dirname(parsed.markdownPath), 'images');
  if (existsSync(parsedImages)) {
    await cp(parsedImages, path.join(resultDir, 'images'), { recursive: true });
  }
  return { sections: translatedCount, images: parsed.images };
}
