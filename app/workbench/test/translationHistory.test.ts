import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { PdfTranslationJob } from '../shared/pdfTranslation.js';
import { PdfTranslationQueue } from '../src/lib/pdfTranslationQueue.js';
import { TranslationHistory } from '../src/lib/translationHistory.js';
import { resolvePython } from '../src/lib/python.js';

const key = (n: number) => n.toString(16).padStart(64, '0');
const model = 'test/history';
const timestamp = '2025-05-01T00:00:00.000Z';
async function fixture(t: test.TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'translation-history-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const base = path.join(root, '.zhiyue/data/translations');
  await mkdir(base, { recursive: true });
  const store = new TranslationHistory(root, resolvePython());
  async function result(paper: string, n: number, jobId?: string, body = true) {
    const dir = path.join(base, paper, key(n));
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'result.json'), JSON.stringify({
      key: key(n), model, completedAt: timestamp, sections: 1, images: 0, sourceHash: key(999), jobId,
    }));
    if (body) await writeFile(path.join(dir, 'zh.md'), '测试译本');
    return path.join(dir, 'zh.md');
  }
  return { root, result, store };
}

test('旧成品逐版本恢复，中断按发布凭据判断，重启不重复且保留原文修改时间', async t => {
  const { store, result } = await fixture(t);
  const body = await result('L001', 1);
  const mtime = (await stat(body)).mtimeMs;
  await result('L001', 2);
  await result('L002', 3, undefined, false);
  await result('L003', 4, 'published');
  const job: PdfTranslationJob = {
    id: 'published', paperId: 'L003', model, key: key(4), status: 'saving', percent: 99, stage: '保存译本',
    createdAt: timestamp, updatedAt: timestamp,
  };
  await store.admit([job, { ...job, id: 'interrupted', paperId: 'L001', key: key(1) }]);
  const first = await store.load();
  assert.equal(first.jobs.length, 4);
  assert.equal(first.jobs.filter(j => j.stage === '从已有译本恢复').length, 2);
  assert.equal(first.jobs.find(j => j.id === 'published')?.status, 'completed');
  assert.equal(first.jobs.find(j => j.id === 'interrupted')?.status, 'failed');
  assert.equal(first.diagnostics.length, 1);
  assert.deepEqual(await store.load(), first);
  assert.equal((await stat(body)).mtimeMs, mtime);
});

test('同篇多个恢复记录只清理选中的版本，重启保留其他版本', async t => {
  const { store, result } = await fixture(t);
  await result('L859', 1);
  await result('L859', 2);
  const first = await store.load();
  const [keep, remove] = first.jobs;
  const queue = new PdfTranslationQueue(async () => assert.fail('意外启动翻译'), () => {}, store);
  queue.restore(first);
  await queue.deleteJob(remove!.id);
  assert.equal(queue.forPaper('L859')?.id, keep!.id);
  await queue.close();
  assert.deepEqual((await store.load()).jobs, [keep]);
});

test('批次事务回滚，失败写入可重试，四种终态与请求编号跨重启保留', async t => {
  const { store, root } = await fixture(t);
  const request = { model, paperIds: ['L001', 'L002', 'L003', 'L004'], requestId: 'replay-history' };
  const batch = { ...request, id: 'batch-one', regenerate: false, createdAt: timestamp, jobIds: ['a', 'b', 'c', 'd'] };
  const record = { batch, signature: JSON.stringify([request.paperIds, model, false]), cancelRequested: false };
  const statuses = ['completed', 'failed', 'cancelled', 'skipped'] as const;
  const jobs = statuses.map((status, i): PdfTranslationJob => ({
    id: batch.jobIds[i]!, batchId: batch.id, paperId: request.paperIds[i]!, model, status, stage: status,
    percent: 100, key: null, createdAt: timestamp, updatedAt: timestamp,
    ...(status === 'failed' ? { error: '测试翻译失败' } : {}),
  }));
  await assert.rejects(store.admit(jobs.slice(1), record));
  assert.deepEqual((await store.load()).batches, []);
  await store.admit(jobs, record);
  const blocker = path.join(root, '.zhiyue/data/library.sqlite-wal');
  await mkdir(blocker);
  const revised = { ...jobs[1]!, error: '最新失败原因' };
  store.changed(revised);
  await assert.rejects(store.flush());
  await rm(blocker, { recursive: true });
  await store.flush();
  const snapshot = await store.load();
  const queue = new PdfTranslationQueue(async () => assert.fail('恢复过程意外开始翻译'), () => {});
  queue.restore(snapshot);
  assert.deepEqual(queue.snapshot().jobs.map(j => j.status), statuses);
  assert.equal(queue.forPaper('L002')?.error, revised.error);
  assert.deepEqual(queue.replay(request)?.jobIds, batch.jobIds);
  assert.throws(() => queue.replay({ ...request, regenerate: true }), /已用于其他批次/);
  await queue.close();
});
