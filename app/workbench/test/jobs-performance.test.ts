import { seed, jobs as savedJobs } from './helpers/sqliteFixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { JobManager, type BatchSummary, type JobEvent, type JobRecord } from '../src/lib/jobs.js';

async function fixture(t: test.TestContext) {
  const temporary = path.resolve('build/test-tmp');
  await mkdir(temporary, { recursive: true });
  const root = await mkdtemp(path.join(temporary, 'job-updates-'));
  const events: JobEvent[] = [];
  const manager = new JobManager({ root, stateDir: path.join(root, '.zhiyue/data'), emit: (event) => events.push(event) });
  t.after(async () => { await manager.close(); await rm(root, { recursive: true, force: true }); });
  await manager.ready;
  return { root, manager, events };
}

const record = (): JobRecord => ({
  id: 'synthetic', batch: null, title: '日志夹具', status: 'running', log: '', steps: [],
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
});

test('入队存盘失败不留下永久排队记录，修复磁盘后新任务可可靠执行', async (t) => {
  const { manager, events } = await fixture(t);
  const file = path.join(manager.stateDir, 'library.sqlite-wal');
  await mkdir(file);
  try {
    await assert.rejects(manager.refreshCatalog());
    assert.deepEqual(manager.listJobs(), []);
    assert.equal(events.length, 0, '受理失败不能广播排队任务');
  } finally { await rm(file, { recursive: true, force: true }); }
  let executed = false;
  const accepted = await manager._enqueue({ title: '恢复后任务' }, async () => { executed = true; });
  await manager.queue;
  assert.equal(executed, true);
  const saved = savedJobs(manager.root);
  assert.equal(saved.length, 1);
  assert.equal(saved[0]!.id, accepted.id);
  assert.equal(saved[0]!.status, 'completed');
});

test('日志立即脱敏且限长，通知每100毫秒合并，终态和关闭立即刷新并清理计时器', async (t) => {
  const { manager, events } = await fixture(t);
  const job = record();
  manager.jobs.push(job);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (let index = 0; index < 1000; index++) manager._log(job, `第${index}行\n`);
  manager._log(job, 'Authorization: Bearer fixture-secret\n');
  assert.equal(events.length, 0);
  assert.match(job.log, /第999行/);
  assert.doesNotMatch(job.log, /fixture-secret/);
  t.mock.timers.tick(99);
  assert.equal(events.length, 0);
  t.mock.timers.tick(1);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.job.log, job.log);
  manager._log(job, '末行\n');
  job.status = 'completed';
  manager._notify(job);
  assert.equal(events.length, 2);
  assert.match(events[1]!.job.log, /末行/);
  assert.equal(events[1]!.job.status, 'completed');
  t.mock.timers.tick(1000);
  assert.equal(events.length, 2, '终态后不能再触发旧日志通知');
  manager._log(job, '关闭前最新日志\n');
  await manager.close();
  const count = events.length;
  assert.match(events.at(-1)!.job.log, /关闭前最新日志/);
  t.mock.timers.tick(1000);
  assert.equal(events.length, count);
  const saved = savedJobs(manager.root);
  assert.equal(saved[0]!.log, job.log);
});

test('摘要收尾后立即删除失败任务，排队快照、日志定时器和关闭都不能重建记录', async t => {
  const { manager, root } = await fixture(t);
  const batch = '终态竞争';
  seed(root, 'batch', { batch_id: batch, entries: [{ item_id: 'I1', status: 'failed' }] });
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const readSummary = manager._summary.bind(manager);
  t.mock.method(manager, '_summary', async (id: string) => { enter(); await gate; return readSummary(id); });
  let removed: Promise<{ removed: true }> | undefined;
  let repeated: Promise<void> | undefined;
  t.mock.method(manager, 'emit', ({ job }: JobEvent) => {
    if (job.status !== 'failed' || removed) return;
    removed = manager.remove({ jobId: job.id });
    repeated = assert.rejects(manager.remove({ jobId: job.id }), { statusCode: 404 });
    // 模拟删除之后排进队列的旧快照和仍待合并的日志。
    const original = manager.jobs.find(item => item.id === job.id)!;
    manager._notify(original);
    void manager._save();
    manager._log(original, '延后刷新的日志');
  });
  const queued = await manager._enqueue({ batch }, async job => {
    job.steps.push({ action: 'download', startedAt: job.createdAt, status: 'failed' });
    throw Error('合成失败日志');
  });
  try {
    await entered;
    assert.equal(manager.getJob(queued.id)?.status, 'running');
    await assert.rejects(manager.remove({ jobId: queued.id }), { statusCode: 409 });
    await assert.rejects(manager.remove({ batch }), { statusCode: 409 });
    assert.equal((await manager.listBatches())[0]?.canRemove, undefined);
  } finally { release(); }
  await manager.queue;
  assert.deepEqual(await removed, { removed: true });
  await repeated;
  await manager.close();
  const restarted = new JobManager({ root, stateDir: manager.stateDir });
  try {
    assert.deepEqual(restarted.listJobs(), []);
    assert.equal((await restarted._summary(batch)).counts.failed, 1);
  } finally { await restarted.close(); }
});

test('写库失败时保留任务和日志，修复后可重试删除', async t => {
  const { manager, root } = await fixture(t);
  const job = await manager._enqueue({ batch: '失败批次' }, async () => { throw Error('失败详情'); });
  await manager.queue;
  const before = manager.getJob(job.id);
  const file = path.join(manager.stateDir, 'library.sqlite-wal');
  await mkdir(file);
  try {
    await assert.rejects(manager.remove({ jobId: job.id }), /数据库路径类型无效/);
    assert.deepEqual(manager.getJob(job.id), before);
  } finally { await rm(file, { recursive: true }); }
  assert.deepEqual(savedJobs(root), [before]);
  assert.deepEqual(await manager.remove({ jobId: job.id }), { removed: true });
  assert.deepEqual(savedJobs(root), []);
});

test('台账摘要读取同库 CLI 提交的记录，并验证批次目录', async t => {
  const { root, manager } = await fixture(t);
  const id = 'batch-one';
  const directory = path.join(root, '.zhiyue/batches', id);
  await mkdir(directory, { recursive: true });
  const update = (count: number) => seed(root, 'batch', { batch_id: id, counts: { pending: count },
    entries: Array.from({length: count}, (_, i) => ({item_id: `I${i}`, status: 'pending'})) });
  update(1);
  const first = await manager._summary(id);
  first.counts.pending = 99;
  assert.equal((await manager._summary(id)).counts.pending, 1);
  update(2);
  assert.equal((await manager._summary(id)).entries, 2);
  const outside = path.join(root, 'outside');
  await mkdir(outside);
  await rm(directory, { recursive: true });
  await symlink(outside, directory, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(manager._batchPath(id), /批次目录逃逸/);
});

test('一次提交一百个 PDF 只读取一次索引，下一批重新查重', async (t) => {
  const { manager, root } = await fixture(t);
  const catalog = path.join(root, '.zhiyue/catalog');
  const uploads = path.join(manager.stateDir, 'uploads');
  await Promise.all([mkdir(catalog, { recursive: true }), mkdir(uploads, { recursive: true })]);
  const uploadPath = path.join(uploads, 'sample.pdf');
  const bytes = Buffer.from('%PDF-1.4 synthetic');
  await writeFile(uploadPath, bytes);
  const digest = createHash('sha256').update(bytes).digest('hex');
  const records = ['L000', 'L001', 'L002'].map((literature_id, index) => ({
    literature_id, sha256: digest.toUpperCase(), file_exists: index > 0,
  }));
  const submit = () => manager.startLocalImports({ category: 'papers/topic',
    uploads: Array.from({ length: 100 }, () => ({ title: '合成论文', uploadPath })) });
  const read = t.mock.method(manager, '_catalogByDigest');
  seed(root, 'catalog', { records });
  await assert.rejects(submit(), /L001/);
  assert.equal(read.mock.callCount(), 1);
  seed(root, 'catalog', { records: [] });
  t.mock.method(manager, '_enqueue', async () => record());
  const { skipped } = await submit();
  assert.equal(read.mock.callCount(), 2);
  assert.equal(skipped.length, 99);
  assert.ok(skipped.every((item) => item.reason.includes('与本批第 1 个文件相同')));
});

test('批次列表按编号倒序且不逐批读取详情', async t => {
  const { root, manager } = await fixture(t);
  for (let i = 0; i < 8; i++) seed(root, 'batch', { batch_id: `batch-${i}`, entries: [], counts: {} });
  t.mock.method(manager, '_summary', () => assert.fail('列表查询不应逐个读取批次'));
  assert.deepEqual((await manager.listBatches()).map(row => row.batch),
    Array.from({ length: 8 }, (_, i) => `batch-${7-i}`));
});
