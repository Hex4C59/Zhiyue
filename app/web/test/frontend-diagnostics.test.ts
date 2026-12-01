import test from 'node:test';
import assert from 'node:assert/strict';
import type { DiagnosticEntry } from '../shared/diagnostics.js';
import { click, fixture, flush, input, until, window } from './helpers/frontendFixture.js';

const route = '/api/diagnostics';

test('下载页按需读取诊断日志，支持级别筛选、刷新和失败重试', async (t) => {
  const page = await fixture(t);
  click(page.$('[data-view="downloads"]'));
  await flush();
  page.workspace.state.jobs.clear();
  page.workspace.state.jobs.set('old', { id: 'old', title: '已归档的下载', status: 'completed' });
  await flush();
  const log = page.target.querySelector<HTMLDetailsElement>('.download-diagnostics')!;
  const summary = log.querySelector('summary')!;
  assert.equal(summary.textContent, '诊断日志');
  assert.equal(log.open, false);
  assert.equal(page.calls.some((call) => call.path === route), false);

  const longContext = `GET /api/${'items/'.repeat(80)}`;
  const rows: DiagnosticEntry[] = [
    { id: '1', createdAt: '2026-06-03T04:05:06Z', level: 'error', source: 'http', context: longContext,
      status: 503, message: '本地服务异常' },
    { id: '2', createdAt: null, level: 'warning', source: 'translation', context: '翻译 L012',
      status: null, message: '模型暂不可用' },
    { id: '3', createdAt: null, level: 'error', source: 'frontend', context: 'vue',
      status: null, message: '面板渲染失败' },
    { id: '4', createdAt: null, level: 'warning', source: 'download', context: '批次 abc',
      status: null, message: '部分文件待确认' },
    { id: '5', createdAt: null, level: 'error', source: 'download', context: '批次 xyz', status: null,
      message: '原任务中断', review: { state: 'verified', summary: '原批次已归档。', checkedAt: '2026-06-04T00:00:00Z',
        evidence: 'xyz/复验/download.json' } },
  ];
  let response: DiagnosticEntry[] | Error = rows;
  let reads = 0;
  const originalApi = page.workspace.api;
  t.mock.method(page.workspace, 'api', async (path: string, options?: RequestInit) => {
    if (path !== route) return originalApi(path, options);
    assert.equal(options?.method ?? 'GET', 'GET');
    reads++;
    if (response instanceof Error) throw response;
    return response;
  });
  const messages = () => [...log.querySelectorAll('.diagnostic-list li p')].map((node) => node.textContent);
  const selectLevel = async (label: string) => {
    const button = [...log.querySelectorAll('button')].find((item) => item.textContent === label)!;
    click(button);
    await flush();
    assert.equal(button.getAttribute('aria-pressed'), 'true');
  };
  const refresh = () => click(log.querySelector('.diagnostic-tools > button'));

  click(summary);
  await until(() => messages().length === 4);
  assert.equal(page.$('.download-results'), null);
  assert.ok(page.$('#downloads-view.idle .download-steps'));
  assert.match(page.$('.download-intro .history-link').textContent, /历史任务（1）/);
  assert.deepEqual([...log.querySelectorAll('li strong')].map((node) => node.textContent),
    ['接口请求', '翻译任务', '前端界面', '下载任务']);
  assert.equal(log.querySelector('li code')?.textContent, longContext);
  assert.match(log.querySelector('li')!.textContent, /HTTP 503/);
  assert.equal(log.querySelector('time')?.dateTime, rows[0].createdAt);
  await selectLevel('警告');
  assert.deepEqual(messages(), ['模型暂不可用', '部分文件待确认']);
  await selectLevel('错误');
  assert.deepEqual(messages(), ['本地服务异常', '面板渲染失败']);
  await selectLevel('全部');
  assert.deepEqual(messages(), rows.slice(0, 4).map((entry) => entry.message));
  const reviewTab = (name: string) => [...log.querySelectorAll('[aria-label="复验状态"] button')]
    .find(button => button.textContent.includes(name))!;
  click(reviewTab('已复验'));
  await until(() => messages().length === 1);
  assert.deepEqual(messages(), ['原任务中断']);
  const review = log.querySelector<HTMLDetailsElement>('.diagnostic-review')!;
  click(review.querySelector('summary'));
  assert.match(review.textContent, /原批次已归档/);
  click(reviewTab('待处理'));
  await until(() => messages().length === 4);
  assert.equal(reads, 1);

  response = [];
  refresh();
  await until(() => log.textContent.includes('暂无诊断日志'));
  response = new Error('服务暂不可用');
  refresh();
  await until(() => log.textContent.includes('读取诊断日志失败：服务暂不可用'));
  assert.equal(log.querySelector('.diagnostic-tools > button')?.textContent.trim(), '重试');
  response = [rows[1]];
  refresh();
  await until(() => messages().length === 1);
  await selectLevel('错误');
  assert.match(log.textContent, /暂无错误日志/);
  click(summary);
  await flush();
  assert.equal(log.open, false);
  assert.equal(reads, 4);
});

test('前端异常保留控制台可见性，单次上报消息首行并在卸载时清理监听', async (t) => {
  const page = await fixture(t);
  click(page.$('[data-view="downloads"]'));
  await flush();
  const printed = t.mock.method(console, 'error', (_error: unknown) => {});
  const crash = Object.assign(new Error('表单异常\n调试详情'), { request: { body: '私有载荷' } });
  t.mock.method(page.workspace, 'createDownload', async () => { throw crash; });
  input(page.$('#download-input'), '待下载论文');
  page.$('#download-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await flush();
  assert.ok(printed.mock.calls.some((call) => call.arguments[0] === crash));

  const firstLine = '窗'.repeat(500);
  const windowError = new window.ErrorEvent('error', { message: `${firstLine}超长\r\n详情`, cancelable: true });
  const rejection = new window.PromiseRejectionEvent('unhandledrejection', {
    promise: Promise.resolve(), reason: { request: { body: '私有载荷' } }, cancelable: true,
  });
  assert.equal(window.dispatchEvent(windowError), true);
  assert.equal(window.dispatchEvent(rejection), true);
  await flush();
  // 夹具对未配置的上报接口返回拒绝，每个异常仍只对应一个 POST。
  const reports = () => page.calls.filter((call) => call.path === route);
  assert.deepEqual(reports().map((call) => call.body), [
    { kind: 'vue', message: '表单异常' },
    { kind: 'error', message: firstLine },
    { kind: 'unhandledrejection', message: '未提供错误消息' },
  ]);
  assert.ok(reports().every((call) =>
    call.method === 'POST' && call.headers.get('content-type') === 'application/json'));
  page.unmount();
  window.dispatchEvent(windowError);
  window.dispatchEvent(rejection);
  await flush();
  assert.equal(reports().length, 3);
});
