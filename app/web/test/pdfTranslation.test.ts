import { seed } from './helpers/sqliteFixture.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../src/server.js';
import {
  PDF_TRANSLATION_REVISION, splitMarkdownBlocks, translateMarkdownBlocks,
} from '../src/lib/pdfTranslationWorker.js';
import { resolvePython } from '../src/lib/python.js';
import { runTranslationWorker } from '../src/lib/pdfTranslationWorker.js';
import type { TranslationModel } from '../src/lib/pdfTranslationWorker.js';
import type { PdfTranslationMarkdown, PdfTranslationStatus } from '../shared/pdfTranslation.js';

const sha256 = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
const modelId = 'test/luna';
const model: TranslationModel = {
  id: modelId,
  fingerprint: JSON.stringify([modelId, 'openai', 'https://api.example.invalid']),
  complete: async () => '',
};

const alternate: TranslationModel = { ...model, id: 'custom/sol', fingerprint: 'custom/sol' };

const gate = () => {
  let resolve!: () => void;
  return { promise: new Promise<void>((done) => { resolve = done; }), resolve };
};

async function waitFor<T>(read: () => Promise<T>, ready: (value: T) => boolean): Promise<T> {
  for (let i = 0; i < 80; i++) {
    const value = await read();
    if (ready(value)) return value;
    await new Promise((done) => setTimeout(done, 25));
  }
  throw new Error('等待翻译任务终态超时');
}

test('Markdown 切块保留英文标题、HTML/管道表格、独立公式与插图，仅翻译正文与图注', async () => {
  const source = [
    '# A Survey of Deep Learning',
    '',
    '## 1. Introduction',
    '',
    'Deep learning has transformed computer vision [1–3].',
    '',
    '$$',
    'E = mc^2',
    '$$',
    '',
    '![](images/fig1.png)',
    '',
    'Fig. 1. Overview of the architecture.',
    '',
    '<table><tr><th>Model</th><th>Acc</th></tr><tr><td>ResNet</td><td>95.2%</td></tr></table>',
    '',
    '| Dataset | Size |',
    '| --- | --- |',
    '| ImageNet | 1.2M |',
  ].join('\n');

  const blocks = splitMarkdownBlocks(source);
  assert.deepEqual(
    blocks.map((b) => b.kind),
    ['heading', 'heading', 'prose', 'math', 'image', 'prose', 'table', 'table'],
  );

  const sent: string[] = [];
  const { markdown, translatedCount } = await translateMarkdownBlocks(
    blocks,
    {
      ...model,
      complete: async (mode, text) => {
        sent.push(mode);
        if (mode === 'batch') {
          const items = JSON.parse(text.slice(text.indexOf('['))) as Array<{ id: number; text: string }>;
          return JSON.stringify(items.map(({ id, text: src }) => ({
            id,
            output: src.includes('Fig. 1') ? '图 1. 整体架构概览。' : '深度学习改变了计算机视觉 [1–3]。',
          })));
        }
        return text;
      },
    },
    AbortSignal.timeout(5000),
  );

  assert.equal(translatedCount, 2);
  assert.deepEqual(sent, ['batch']);
  assert.match(markdown, /^# A Survey of Deep Learning/m);
  assert.match(markdown, /^## 1\. Introduction/m);
  assert.match(markdown, /深度学习改变了计算机视觉 \[1–3\]。/);
  assert.match(markdown, /图 1\. 整体架构概览。/);
  assert.match(markdown, /<table><tr><th>Model<\/th>/);
  assert.match(markdown, /\| ImageNet \| 1\.2M \|/);
  assert.match(markdown, /!\[\]\(images\/fig1\.png\)/);
});

test('切块自动清洗 docvortex 噪声、规范层级与列表、跳过作者元信息与参考文献并传递上下文', async () => {
  const source = [
    '# IEMOCAP: Interactive emotional dyadic motion capture database',
    '',
    'Carlos Busso, Murtaza Bulut,',
    '',
    'Emily Mower and',
    '',
    'Shrikanth S. Narayanan',
    '',
    'University of Southern California',
    '',
    'Abstract. Emotion is expressed through speech and gestures.',
    '',
    '## 1. Introduction',
    '',
    '<small><span class="docvortex-page-footnote" data-block-type="page_footnote" style="color:#6b7280">c 2008 Kluwer.</span></small>',
    '',
    '− Database must contain natural dialogues.',
    '',
    'Carlos Busso et al.',
    '',
    '## 3.1. Material selection',
    '',
    '## 3.1.2. Detailed setup',
    '',
    'Actors performed scripted and spontaneous scenes.',
    '',
    '## References',
    '',
    '1. Busso, C., 2008. IEMOCAP database.',
    '',
    '## Appendix',
    '',
    'Supplementary notes for the dataset.',
  ].join('\n');

  const blocks = splitMarkdownBlocks(source);
  assert.deepEqual(
    blocks.map((b) => b.kind),
    ['heading', 'meta', 'meta', 'prose', 'heading', 'prose', 'heading', 'heading', 'prose', 'heading', 'reference', 'heading', 'prose'],
  );
  assert.equal(blocks[1]?.text, 'Carlos Busso, Murtaza Bulut, Emily Mower and Shrikanth S. Narayanan');
  assert.equal(blocks[5]?.text, '- Database must contain natural dialogues.');
  assert.equal(blocks[6]?.text, '### 3.1. Material selection');
  assert.equal(blocks[7]?.text, '#### 3.1.2. Detailed setup');

  const contexts: Array<string | undefined> = [];
  const { markdown, translatedCount } = await translateMarkdownBlocks(
    blocks,
    {
      ...model,
      complete: async (mode, text, _signal, _retry, context) => {
        contexts.push(context);
        if (mode === 'batch') {
          const items = JSON.parse(text.slice(text.indexOf('['))) as Array<{ id: number; text: string }>;
          return JSON.stringify(items.map(({ id, text: src }) => ({ id, output: `译:${src}` })));
        }
        return `译:${text}`;
      },
    },
    AbortSignal.timeout(5000),
  );

  assert.equal(translatedCount, 4);
  assert.ok(contexts[0]?.includes('IEMOCAP'));
  assert.ok(contexts[0]?.includes('Emotion is expressed'));
  assert.doesNotMatch(markdown, /docvortex-page-footnote/);
  assert.doesNotMatch(markdown, /Carlos Busso et al\./);
  assert.match(markdown, /Carlos Busso, Murtaza Bulut, Emily Mower and Shrikanth S\. Narayanan/);
  assert.match(markdown, /1\. Busso, C\., 2008\. IEMOCAP database\./);
  assert.doesNotMatch(markdown, /译:1\. Busso/);
  assert.match(markdown, /译:Supplementary notes for the dataset\./);
});

test('分组只重试缺项、重复和空译文，乱序结果按原段落拼接', async () => {
  const blocks = Array.from({ length: 8 }, (_, i) => ({ kind: 'prose' as const, text: `Paragraph ${i+1}` }));
  const calls: number[][] = [];
  const result = await translateMarkdownBlocks(blocks, { ...model, complete: async (_mode, prompt) => {
    const ids = JSON.parse(prompt.slice(prompt.indexOf('['))).map((v: {id: number}) => v.id) as number[];
    calls.push(ids);
    return JSON.stringify((calls.length === 1 ? [8, 7, 6, 5, 4, 2, 1, 1] : ids).map(id =>
      ({ id, output: calls.length === 1 && id === 4 ? ' ' : `译${id}` })));
  } }, AbortSignal.timeout(3000));
  assert.deepEqual(calls, [[1,2,3,4,5,6,7,8], [1,3,4]]);
  assert.equal(result.markdown.trim(), blocks.map((_,i) => `译${i+1}`).join('\n\n'));
});

test('重新启动工作器按段续译，换轮次重新翻译', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'translation-resume-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'input.pdf');
  const script = path.join(root, 'parser.py');
  await writeFile(source, 'sample');
  await writeFile(script, [
    'import json,sys,pathlib',
    'work=pathlib.Path(sys.argv[sys.argv.index("--work")+1])',
    'md=work/"source.md"',
    'md.write_text("First paragraph.\\n\\nSecond paragraph.\\n\\nThird paragraph.")',
    'print(json.dumps(dict(type="parsed", markdown=str(md), images=0, fingerprint="a"*64)))',
  ].join('\n'));
  async function attempt(round: string, interrupt = false) {
    const work = await mkdtemp(path.join(root, 'work-'));
    const controller = new AbortController();
    const sent: string[] = [];
    const run = runTranslationWorker({ root, paperId: 'L001', source, sourceHash: sha256('sample'), work,
      script, python: resolvePython(), mineru: 'fixture', generation: round, signal: controller.signal,
      progress: (_, stage) => { if (interrupt && /翻译正文 \(1\//.test(stage)) controller.abort(); },
      model: { ...model, maxOutputTokens: 8, complete: async (_, text, signal) => {
        sent.push(text);
        if (interrupt && text.startsWith('Second')) {
          await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
          signal.throwIfAborted();
        }
        return `译${text}`;
      } },
    });
    if (interrupt) await assert.rejects(run);
    else assert.equal((await run).sections, 3);
    return sent;
  }
  await attempt('one', true);
  assert.deepEqual(await attempt('one'), ['Second paragraph.', 'Third paragraph.']);
  assert.equal((await attempt('two')).length, 3);
});

test('批量 JSON 格式错误时自动降级为逐段翻译，顽固单段异常安全回退原文', async () => {
  const blocks = splitMarkdownBlocks([
    'First paragraph about methods.',
    '',
    'Second paragraph with tricky text.',
  ].join('\n'));
  const calls: Array<{ mode: string; retry?: boolean }> = [];
  const { markdown, translatedCount } = await translateMarkdownBlocks(
    blocks,
    {
      ...model,
      complete: async (mode, text, _signal, retry) => {
        calls.push({ mode, retry });
        if (mode === 'batch') return 'not valid json';
        if (text.includes('Second')) throw new Error('model transient error');
        return '第一段关于方法。';
      },
    },
    AbortSignal.timeout(5000),
  );
  assert.equal(translatedCount, 1);
  assert.match(markdown, /第一段关于方法。/);
  assert.match(markdown, /Second paragraph with tricky text\./);
  assert.equal(calls.some((c) => c.mode === 'batch'), true);
  assert.equal(calls.some((c) => c.mode === 'paragraph' && c.retry === true), true);
});

test('译本发布、Markdown 读取、图片资产边界、重新生成与取消/失败回滚', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'zhiyue-md-translation-'));
  const publish = gate();
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  t.after(async () => {
    publish.resolve();
    await app?.close();
    await rm(root, { recursive: true, force: true });
  });
  const papers = path.join(root, 'papers');
  const source = path.join(papers, 'a.pdf');
  const original = Buffer.from('%PDF-1.4\nsynthetic paper\n%%EOF');
  const sourceHash = sha256(original);
  await mkdir(papers);
  await mkdir(path.join(root, '.zhiyue/catalog'), { recursive: true });
  await writeFile(source, original);
  seed(root, 'catalog', {
    records: [{ literature_id: 'L001', file: 'papers/a.pdf' }],
  });

  const oldKey = sha256(JSON.stringify([sourceHash, model.fingerprint, PDF_TRANSLATION_REVISION]));
  const oldTime = '2026-01-01T00:00:00.000Z';
  const oldDir = path.join(root, '.zhiyue/data/translations/L001', oldKey);
  await mkdir(path.join(oldDir, 'images'), { recursive: true });
  await writeFile(path.join(oldDir, 'zh.md'), '# Old Title\n\n旧版中文精读。\n![](images/fig1.png)\n');
  await writeFile(path.join(oldDir, 'images/fig1.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  await writeFile(path.join(oldDir, 'result.json'), JSON.stringify({
    key: oldKey, sourceHash, model: modelId, completedAt: oldTime, sections: 1, images: 1,
  }));

  let runs = 0;
  let operation: 'publish' | 'cancel' | 'fail' = 'publish';
  const server = await createApp({
    root, connectPi: false,
    translation: {
      getModel: (id) => !id || id === modelId ? model : id === alternate.id ? alternate : undefined,
      mineruCommand: process.execPath,
      worker: async ({ work, signal }) => {
        runs++;
        if (operation === 'fail') throw new Error('合成翻译任务失败');
        if (operation === 'cancel') {
          signal.throwIfAborted();
          await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
          signal.throwIfAborted();
        }
        await publish.promise;
        const resultDir = path.join(work, 'result');
        await mkdir(path.join(resultDir, 'images'), { recursive: true });
        await writeFile(path.join(resultDir, 'zh.md'), '# New Title\n\n新版中文精读。\n');
        await writeFile(path.join(resultDir, 'images/fig2.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
        return { sections: 2, images: 1 };
      },
    },
  });
  app = server;
  await new Promise<void>((resolve) => server.server.listen(0, '127.0.0.1', resolve));
  const address = server.server.address();
  assert.ok(address && typeof address === 'object');
  const route = `http://127.0.0.1:${address.port}/api/papers/L001/translation`;
  const post = (url: string, body: unknown) => fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const get = async () => (await fetch(route)).json() as Promise<PdfTranslationStatus>;

  // 缓存命中返回 200
  const cachedRes = await post(route, { model: modelId });
  assert.equal(cachedRes.status, 200);
  assert.equal(runs, 0);

  // 读取旧译本 Markdown、导出和图片资产（并验证拒绝路径穿越）
  const md = await (await fetch(`${route}/markdown?key=${oldKey}`)).json() as PdfTranslationMarkdown;
  assert.match(md.text, /旧版中文精读/);
  const assetOk = await fetch(`${route}/asset?key=${oldKey}&file=fig1.png`);
  assert.equal(assetOk.status, 200);
  assert.equal((await fetch(`${route}/asset?key=${oldKey}&file=../result.json`)).status, 400);
  const exported = await fetch(`${route}/file?key=${oldKey}&download=1`);
  assert.equal(exported.status, 200);
  assert.match(await exported.text(), /旧版中文精读/);

  // 当前有默认模型的译本。换用另一模型重新生成时展示旧译本，发布后改为新版。
  const regenRes = await post(route, { model: alternate.id, regenerate: true });
  assert.equal(regenRes.status, 202);
  const started = await regenRes.json() as PdfTranslationStatus;
  assert.ok(started.job);
  const newKey = started.job.key;
  assert.notEqual(newKey, oldKey);
  assert.equal(started.result?.key, oldKey);
  assert.equal((await get()).result?.key, oldKey);
  publish.resolve();
  const ready = await waitFor(get, (state) => ['completed', 'failed'].includes(state.job?.status ?? ''));
  assert.equal(ready.job?.status, 'completed', ready.job?.error);
  assert.equal(ready.result?.key, newKey);
  assert.equal(ready.result?.model, alternate.id);
  assert.equal(ready.model, modelId);
  const newMd = await (await fetch(`${route}/markdown?key=${newKey}`)).json() as PdfTranslationMarkdown;
  assert.match(newMd.text, /新版中文精读/);

  // 缓存仍按请求的模型匹配，缓存命中不改变阅读器当前展示的译本。
  const defaultCached = await post(route, { model: modelId });
  assert.equal(defaultCached.status, 200);
  assert.equal((await defaultCached.json() as PdfTranslationStatus).result?.key, oldKey);
  assert.equal((await get()).result?.key, newKey);
  assert.equal(runs, 1);

  // 切回默认模型再生成，取消与失败均保留上次成功的译本。
  operation = 'cancel';
  const cancelStart = await (await post(route, { model: modelId, regenerate: true })).json() as PdfTranslationStatus;
  assert.equal(cancelStart.result?.key, newKey);
  assert.equal((await post(`${route}/cancel`, { jobId: cancelStart.job?.id })).status, 202);
  assert.equal((await waitFor(get, (s) => s.job?.status === 'cancelled')).result?.key, newKey);

  operation = 'fail';
  await post(route, { model: modelId, regenerate: true });
  const failed = await waitFor(get, (s) => s.job?.status === 'failed');
  assert.match(failed.job?.error ?? '', /合成翻译任务失败/);
  assert.equal(failed.result?.key, newKey);
  assert.deepEqual(await readdir(path.join(root, '.zhiyue/tmp')), []);
});

test('助手只读接口读取与当前原文匹配的最新已完成译本，并按 offset/limit 分段', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'zhiyue-md-read-'));
  const papers = path.join(root, 'papers');
  const source = path.join(papers, 'a.pdf');
  const original = Buffer.from('%PDF-1.4\nsynthetic paper\n%%EOF');
  const sourceHash = sha256(original);
  await mkdir(papers);
  await mkdir(path.join(root, '.zhiyue/catalog'), { recursive: true });
  await writeFile(source, original);
  seed(root, 'catalog', {
    records: [{ literature_id: 'L001', file: 'papers/a.pdf' }],
  });
  const key = sha256(JSON.stringify([sourceHash, model.fingerprint, PDF_TRANSLATION_REVISION]));
  const dir = path.join(root, '.zhiyue/data/translations/L001', key);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'zh.md'), '# 标题\n\n这是中文精读正文。\n');
  await writeFile(path.join(dir, 'result.json'), JSON.stringify({
    key, sourceHash, model: modelId, completedAt: '2026-02-02T00:00:00.000Z', sections: 1, images: 0,
  }));
  const app = await createApp({ root, connectPi: false, translation: { getModel: () => model } });
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });

  // createApp 把 PdfTranslationService 的只读接口装配成助手的回调，这里直接验证同一回调。
  const readMarkdown = async (offset?: number, limit?: number): Promise<Record<string, unknown>> => {
    const callback = app.chats.readPaperTranslation;
    assert.ok(callback);
    return await callback('L001', offset, limit) as Record<string, unknown>;
  };
  const full = await readMarkdown();
  assert.equal(full.available, true);
  assert.equal(full.key, key);
  assert.equal(full.model, modelId);
  assert.equal(full.totalChars, 16);
  assert.equal(full.truncated, false);
  assert.match(String(full.text), /中文精读正文/);

  // 正文以 "# 标题\n\n" 开头，offset 4 正好落在两个换行之后、"这是中文精读" 之前。
  const sliced = await readMarkdown(4, 8);
  assert.equal(sliced.offset, 4);
  assert.equal(sliced.text, '\n\n这是中文精读');
  assert.equal(sliced.truncated, true);
  const tail = await readMarkdown(16, 10);
  assert.deepEqual([tail.text, tail.truncated], ['', false]);

  await assert.rejects(readMarkdown(-1, 10), /偏移或长度无效/);
  await assert.rejects(readMarkdown(0, 0), /偏移或长度无效/);
  await assert.rejects(readMarkdown(0, 120001), /偏移或长度无效/);

  // 原文变更后哈希不匹配，即使有旧译本也返回 available=false。
  await writeFile(source, Buffer.from('%PDF-1.4\nsynthetic paper v2\n%%EOF'));
  const stale = await readMarkdown();
  assert.equal(stale.available, false);
  assert.match(String(stale.message), /暂无与当前原文匹配/);

  // 没有译本目录时同样返回 available=false，而不是 404。
  await rm(path.join(root, '.zhiyue/data/translations'), { recursive: true, force: true });
  await writeFile(source, original);
  const missing = await readMarkdown();
  assert.equal(missing.available, false);
  assert.equal('text' in missing, false);
});
