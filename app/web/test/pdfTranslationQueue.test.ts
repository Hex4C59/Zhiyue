import assert from 'node:assert/strict';
import test from 'node:test';
import { PdfTranslationQueue } from '../src/lib/pdfTranslationQueue.js';
import type { PdfTranslationServiceEvent } from '../shared/pdfTranslation.js';
import { translateMarkdownBlocks } from '../src/lib/pdfTranslationWorker.js';
import type { MarkdownBlock, TranslationModel } from '../src/lib/pdfTranslationWorker.js';

const gate = () => {
  let resolve!: () => void;
  return { promise: new Promise<void>((done) => { resolve = done; }), resolve };
};
async function until(ready: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (ready()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('等待队列状态超时');
}
const request = { requestId: 'queue-test-request', paperIds: ['L001', 'L002', 'L003'], model: 'test/model' };

test('千篇任务只发送一次成员清单，进度事件修订连续', async (t) => {
  const events: PdfTranslationServiceEvent[] = [];
  const queue = new PdfTranslationQueue(async (entry) => {
    queue.update(entry, { status: 'skipped', stage: '已有译本' });
  }, (event) => events.push(event));
  t.after(() => queue.close());
  const paperIds = Array.from({ length: 1000 }, (_, index) => `L${index + 1}`);
  await queue.batch({ ...request, paperIds }, 'fingerprint');
  const admission = events[0]!;
  assert.ok(admission.type === 'pdfTranslationQueue' && 'batch' in admission);
  assert.deepEqual(admission.jobs.map((job) => job.queuePosition), paperIds.map((_, index) => index + 1));
  await until(() => queue.forPaper('L1000')?.status === 'skipped');
  const done = queue.snapshot();
  assert.equal(done.batches[0]?.counts.skipped, 1000);
  assert.equal(events.length, 2001);
  assert.equal(events.filter(({ type }) => type === 'pdfTranslationQueue').length, 1);
  assert.ok(events.every((event, index) => event.revision === index + 1));
  assert.equal(queue.revision, events.length);
});

test('保存时取消批次保留成品，另一个执行名额可继续处理单篇', async (t) => {
  const publishing = gate();
  t.after(publishing.resolve);
  const calls: string[] = [];
  let savingSignal: AbortSignal | undefined;
  const queue = new PdfTranslationQueue(async (entry, signal) => {
    calls.push(entry.job.paperId);
    if (entry.job.paperId === 'L001') {
      savingSignal = signal;
      queue.update(entry, { status: 'saving', stage: '保存译本', percent: 99 });
      await publishing.promise;
    } else if (entry.job.paperId === 'L002') {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      signal.throwIfAborted();
    }
    queue.update(entry, { status: 'completed', stage: '翻译完成', percent: 100 });
  }, () => {});
  t.after(() => queue.close());
  const batch = await queue.batch(request, 'fingerprint');
  await until(() => !!savingSignal);
  queue.cancelBatch(batch.id);
  queue.cancelBatch(batch.id);
  assert.equal(savingSignal?.aborted, false);
  const waiting = queue.snapshot().batches[0]!;
  assert.equal(waiting.status, 'cancelling');
  assert.equal(waiting.counts.cancelled, 1);
  assert.throws(() => queue.cancel('L001', batch.jobIds[0]!), /没有可取消/);
  await queue.single('L004', request.model, 'fingerprint', false, '0'.repeat(64));
  await until(() => queue.forPaper('L004')?.status === 'completed');
  assert.deepEqual(calls, ['L001', 'L002', 'L004']);
  assert.equal(queue.forPaper('L001')?.status, 'saving');
  publishing.resolve();
  await until(() => queue.forPaper('L001')?.status === 'completed');
  const done = queue.snapshot().batches[0]!;
  assert.equal(done.status, 'cancelled');
  assert.deepEqual([done.counts.completed, done.counts.cancelled], [1, 2]);
});

test('关闭时先停止派发并取消排队项，等待当前请求清理，关闭后不再受理', async (t) => {
  const cleanup = gate();
  t.after(cleanup.resolve);
  const calls: string[] = [];
  const signals: AbortSignal[] = [];
  const queue = new PdfTranslationQueue(async (entry, currentSignal) => {
    calls.push(entry.job.paperId);
    signals.push(currentSignal);
    await cleanup.promise;
    currentSignal.throwIfAborted();
  }, () => {});
  const batch = await queue.batch(request, 'fingerprint');
  await until(() => signals.length === 2);
  let ended = false;
  const closing = queue.close().then(() => { ended = true; });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(signals.every((signal) => signal.aborted));
  assert.equal(ended, false);
  assert.equal(queue.snapshot().batches[0]?.counts.cancelled, 1);
  cleanup.resolve();
  await closing;
  assert.deepEqual(calls, ['L001', 'L002']);
  assert.equal(queue.snapshot().batches[0]?.counts.cancelled, 3);
  await assert.rejects(queue.single('L004', request.model, 'fingerprint', false, '0'.repeat(64)), /正在关闭/);
  assert.equal(queue.snapshot().jobs.find(({ id }) => id === batch.jobIds[0])?.status, 'cancelled');
});

test('取消段落并发时等待所有已启动模型请求收尾再拒绝，未处理段落不再启动', async (t) => {
  const delayed = gate();
  const controller = new AbortController();
  t.after(() => { controller.abort(); delayed.resolve(); });
  let calls = 0;
  const model: TranslationModel = {
    id: 'test/drain', fingerprint: 'test/drain',
    complete: async (_mode, _text, signal) => {
      calls++;
      if (calls === 1) return new Promise<string>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      await delayed.promise;
      return '第二个模型请求已结束。';
    },
  };
  const blocks: MarkdownBlock[] = ['First', 'Second', 'Third'].map((word) => ({
    kind: 'prose', text: `${word} paragraph about the experiment. ${'x'.repeat(3000)}`,
  }));
  let settled = false;
  const translating = translateMarkdownBlocks(blocks, model, controller.signal);
  void translating.then(() => { settled = true; }, () => { settled = true; });
  await until(() => calls === 2);
  controller.abort(new Error('取消请求'));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  assert.equal(calls, 2);
  delayed.resolve();
  await assert.rejects(translating, /取消请求/);
  assert.equal(calls, 2);
});
