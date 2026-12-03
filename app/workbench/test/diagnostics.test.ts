import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { DiagnosticEntry } from '../shared/diagnostics.js';
import { createApp } from '../src/server.js';
import { statusError } from '../src/lib/errors.js';
import { libraryDbSync } from '../src/lib/libraryDb.js';
import { seed } from './helpers/sqliteFixture.js';

test('接口警告和界面异常跨重启可查，诊断不包含提交内容、密钥和查询参数', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'zhiyue-diagnostics-'));
  let app = await createApp({ root, connectPi: false });
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
  const listen = async (): Promise<string> => {
    await new Promise<void>(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const address = app.server.address();
    assert.ok(address && typeof address === 'object');
    return `http://127.0.0.1:${address.port}`;
  };
  let base = await listen();
  const list = async (): Promise<DiagnosticEntry[]> => {
    const res = await fetch(`${base}/api/diagnostics`);
    assert.equal(res.status, 200);
    return await res.json() as DiagnosticEntry[];
  };
  assert.deepEqual(await list(), []);
  const paper = `${base}/api/papers/L001/publication?token=private-query`;
  const invalid = await fetch(paper, { method: 'POST', body: 'private-body' });
  assert.equal(invalid.status, 415);
  assert.match(await invalid.text(), /请使用JSON请求/);
  t.mock.method(app.library, 'getPaper', async () => { throw statusError('服务失败 Bearer private-credential', 502); });
  const headers = { 'Content-Type': 'application/json', Origin: base };
  assert.equal((await fetch(paper, { headers, method: 'POST', body: '{}' })).status, 502);
  const report = (body: unknown, origin = base) => fetch(`${base}/api/diagnostics`, {
    method: 'POST', headers: { ...headers, Origin: origin }, body: JSON.stringify(body),
  });
  const err = '组件错误 /download?HMAC=private-query&key=private-key&SrcAppSID=private-id';
  assert.equal((await report({ kind: 'vue', message: `${err}\nprivate-stack` })).status, 201);
  const cut = `${'长'.repeat(499)}📖`.slice(0, 500);
  assert.equal((await report({ kind: 'error', message: cut })).status, 201);
  assert.equal((await report({ kind: 'vue', message: '不应入库' }, 'http://other.invalid')).status, 403);
  assert.equal((await report({ kind: 'fake', message: '不应入库' })).status, 400);
  assert.equal((await report({ kind: 'error', message: '长'.repeat(501) })).status, 400);
  await app.close();
  app = await createApp({ root, connectPi: false });
  base = await listen();
  const rows = await list();
  assert.equal((await fetch(`${base}/api/diagnostics?state=bad`)).status, 400);
  assert.deepEqual(await (await fetch(`${base}/api/diagnostics?state=verified`)).json(), []);
  assert.deepEqual(await (await fetch(`${base}/api/diagnostics?state=pending`)).json(), rows);
  assert.deepEqual(rows.map(item => [item.source, item.level, item.status]), [
    ['frontend', 'error', null], ['frontend', 'error', null], ['http', 'error', 502], ['http', 'warning', 415],
  ]);
  assert.equal(rows[0]?.message, `${'长'.repeat(499)}\uFFFD`);
  assert.match(rows[1]?.message ?? '', /^组件错误/);
  assert.equal(rows[3]?.context, 'POST /api/papers/:id/publication');
  assert.doesNotMatch(JSON.stringify(rows), /private-|不应入库/);
});

test('诊断从当前任务和 PDF 核验记录读取，应用记录在写事务中裁剪到 300 条', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'zhiyue-diagnostic-history-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const now = '2026-12-01T10:00:00.000Z';
  libraryDbSync(root, 'jobs.save', { jobs: [{ id: 'failed-job', title: '下载', batch: null, status: 'failed',
    createdAt: now, updatedAt: now, steps: [], error: 'exit=2', log: '[download]\n错误：远程请求须使用HTTPS\nexit=2' }] });
  seed(root, 'batch', { batch_id: 'batch', entries: [
    { item_id: 'I01', status: 'archived', literature_id: 'L123', validation: { checked_at: '2026-12-01T17:59:00+08:00',
      parser_warnings: '字典含重复键', text_extraction_warning: '首页抽取文本包含缺失字形',
      renders: [{ pdf_page_order: 1, exit_code: 124, warning: '渲染超时' },
        { pdf_page_order: 2, exit_code: 0, warning: '使用便携 Python 的 pypdfium2 渲染' }] } },
    { item_id: 'I02', status: 'failed', failure_reason: '当前渠道尚未取得可核验PDF' },
  ] });
  const list = () => libraryDbSync<DiagnosticEntry[]>(root, 'diagnostics.read');
  const history = list();
  assert.equal(history[0]?.message, '错误：远程请求须使用HTTPS');
  assert.equal(history[1]?.level, 'warning');
  assert.equal(history[1]?.createdAt, '2026-12-01T09:59:00.000Z');
  assert.match(history[1]?.context ?? '', /L123/);
  assert.deepEqual(history.slice(1).map(row => row.message), [
    '字典含重复键', '首页抽取文本包含缺失字形', '第 1 页：渲染超时', '当前渠道尚未取得可核验PDF',
  ]);
  assert.deepEqual(list(), history);
  const entries = Array.from({ length: 305 }, (_, i) => ({ createdAt: '2026-12-02T00:00:00.000Z', level: 'error',
    source: 'frontend', context: 'vue', status: null, message: String(i) }));
  libraryDbSync(root, 'diagnostics.append', { entries });
  const rows = list();
  assert.equal(rows.filter(row => row.createdAt).length, 300);
  assert.equal(rows[0]?.message, '304');
  assert.equal(rows[299]?.message, '5');
  assert.equal(rows.at(-1)?.message, '当前渠道尚未取得可核验PDF');
});
