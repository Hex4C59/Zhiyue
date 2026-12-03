import { randomUUID } from 'node:crypto';
import type { HistorySnapshot, TranslationHistory } from './translationHistory.js';
import {
  activeTranslationJob, PDF_TRANSLATION_CONCURRENCY, translationBatchStatus,
  type PdfTranslationBatch, type PdfTranslationBatchRequest, type PdfTranslationCounts,
  type PdfTranslationJob, type PdfTranslationServiceEvent,
} from '../../shared/pdfTranslation.js';
import { errorMessage, statusError } from './errors.js';

export interface TranslationQueueEntry {
  job: PdfTranslationJob;
  fingerprint: string;
  regenerate: boolean;
  skipAnyCached: boolean;
}

export interface BatchRecord {
  batch: Omit<PdfTranslationBatch, 'counts' | 'status'>;
  signature: string;
  cancelRequested: boolean;
}

interface ActiveEntry {
  entry: TranslationQueueEntry;
  controller: AbortController;
  done: Promise<void>;
}

/** 队列状态变更在同一事件循环中同步完成；异步执行槽直到资源清理结束才释放。 */
export class PdfTranslationQueue {
  private readonly entries = new Map<string, TranslationQueueEntry>();
  private readonly lastByPaper = new Map<string, string>();
  private readonly batches = new Map<string, BatchRecord>();
  private readonly requests = new Map<string, string>();
  private readonly pending: TranslationQueueEntry[] = [];
  private readonly active = new Map<string, ActiveEntry>();
  private preparing?: string;
  private wakePrepared?: () => void;
  private scheduled = false;
  private version = 0;
  get revision(): number { return this.version; }
  private closed = false;
  private admissions = Promise.resolve();

  constructor(
    private readonly run: (
      entry: TranslationQueueEntry, signal: AbortSignal, beginTranslation: () => Promise<void>,
    ) => Promise<void>,
    private readonly emit: (event: PdfTranslationServiceEvent) => void,
    private readonly history?: TranslationHistory,
    private readonly pipeline = false,
  ) {}

  private admit<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.admissions.then(() => { this.ensureOpen(); return operation(); });
    this.admissions = result.then(() => {}, () => {});
    return result;
  }

  restore({ jobs, batches }: HistorySnapshot): void {
    for (const record of batches) {
      this.batches.set(record.batch.id, record);
      this.requests.set(record.batch.requestId, record.batch.id);
    }
    for (const job of jobs) {
      this.entries.set(job.id, { job, fingerprint: '', regenerate: false, skipAnyCached: false });
      if (job.reason !== '已在翻译队列中') this.lastByPaper.set(job.paperId, job.id);
    }
  }

  private positions(): Map<string, number> {
    return new Map(this.pending.filter(({ job }) => job.status === 'queued')
      .map(({ job }, index) => [job.id, index + 1]));
  }

  private copy(job: PdfTranslationJob, positions?: Map<string, number>): PdfTranslationJob {
    const result = { ...job };
    delete result.queuePosition;
    if (job.status === 'queued') result.queuePosition = (positions ?? this.positions()).get(job.id);
    return result;
  }

  update(entry: TranslationQueueEntry, patch: Partial<PdfTranslationJob>): void {
    Object.assign(entry.job, patch, { updatedAt: new Date().toISOString() });
    if (patch.status || patch.key) this.history?.changed(entry.job);
    this.emit({ type: 'pdfTranslation', revision: ++this.version, job: this.copy(entry.job) });
  }

  forPaper(paperId: string): PdfTranslationJob | null {
    const entry = this.entries.get(this.lastByPaper.get(paperId) ?? '');
    return entry ? this.copy(entry.job) : null;
  }

  unfinished(paperId: string): TranslationQueueEntry | undefined {
    const entry = this.entries.get(this.lastByPaper.get(paperId) ?? '');
    return entry && activeTranslationJob(entry.job) ? entry : undefined;
  }

  assertSame(entry: TranslationQueueEntry, model: string, fingerprint: string, regenerate: boolean): void {
    if (entry.job.model !== model || entry.fingerprint !== fingerprint || entry.regenerate !== regenerate) {
      throw statusError('该文献已使用其他翻译配置排队，请先取消原任务。', 409);
    }
  }

  private ensureOpen(): void {
    if (this.closed) throw statusError('翻译服务正在关闭。', 503);
  }

  private create(
    paperId: string, model: string, fingerprint: string, regenerate: boolean,
    batchId?: string, key: string | null = null, occupied = false,
  ): TranslationQueueEntry {
    const timestamp = new Date().toISOString();
    const entry: TranslationQueueEntry = {
      fingerprint, regenerate, skipAnyCached: !!batchId,
      job: {
        id: randomUUID(), paperId, model, key, batchId,
        status: occupied ? 'skipped' : 'queued', percent: occupied ? 100 : 0,
        stage: occupied ? '已跳过' : '排队中', createdAt: timestamp, updatedAt: timestamp,
        ...(occupied ? { reason: '已在翻译队列中' } : {}),
      },
    };
    return entry;
  }

  private register(entry: TranslationQueueEntry): void {
    this.entries.set(entry.job.id, entry);
    if (entry.job.status === 'queued') {
      this.lastByPaper.set(entry.job.paperId, entry.job.id);
      this.pending.push(entry);
    }
  }

  single(paperId: string, model: string, fingerprint: string, regenerate: boolean, key: string): Promise<PdfTranslationJob> {
    return this.admit(async () => {
      const existing = this.unfinished(paperId);
      if (existing) {
        this.assertSame(existing, model, fingerprint, regenerate);
        return this.copy(existing.job);
      }
      const entry = this.create(paperId, model, fingerprint, regenerate, undefined, key);
      await this.history?.admit([entry.job]);
      this.register(entry);
      const job = this.copy(entry.job);
      this.emit({ type: 'pdfTranslation', revision: ++this.version, job });
      this.schedule();
      return job;
    });
  }

  private signature(request: PdfTranslationBatchRequest): string {
    return JSON.stringify([request.paperIds, request.model, request.regenerate === true,
      ...(request.retryBatchId ? [request.retryBatchId] : [])]);
  }

  replay(request: PdfTranslationBatchRequest): PdfTranslationBatch | null {
    const id = this.requests.get(request.requestId);
    if (!id) return null;
    const record = this.batches.get(id)!;
    if (record.signature !== this.signature(request)) {
      throw statusError('该请求编号已用于其他批次，请重新提交。', 409);
    }
    return this.describe(record);
  }

  batch(request: PdfTranslationBatchRequest, fingerprint: string): Promise<PdfTranslationBatch> {
    return this.admit(() => this.createBatch(request, fingerprint));
  }

  private async createBatch(request: PdfTranslationBatchRequest, fingerprint: string): Promise<PdfTranslationBatch> {
    const replayed = this.replay(request);
    if (replayed) return replayed;
    const id = randomUUID();
    const record: BatchRecord = {
      signature: this.signature(request), cancelRequested: false,
      batch: {
        id, requestId: request.requestId, paperIds: [...request.paperIds], jobIds: [], model: request.model,
        regenerate: request.regenerate === true, createdAt: new Date().toISOString(),
      },
    };
    const retryKeys = new Map<string, string | null>();
    if (request.retryBatchId) {
      const prior = this.batches.get(request.retryBatchId)?.batch;
      if (prior?.model !== request.model || prior.regenerate !== !!request.regenerate) {
        throw statusError('原翻译批次或配置已变化。', 409);
      }
      for (const id of prior.jobIds) {
        const { job } = this.entries.get(id)!;
        if (['failed', 'cancelled'].includes(job.status)) retryKeys.set(job.paperId, job.key);
      }
      if (request.paperIds.some(id => !retryKeys.has(id))) throw statusError('只能续译原批次中未完成的文献。', 409);
    }
    const staged = request.paperIds.map((paperId) => this.create(
      paperId, request.model, fingerprint, record.batch.regenerate, id, retryKeys.get(paperId) ?? null,
      !!this.unfinished(paperId),
    ));
    record.batch.jobIds = staged.map(({ job }) => job.id);
    await this.history?.admit(staged.map(({ job }) => job), record);
    this.batches.set(id, record);
    this.requests.set(request.requestId, id);
    for (const entry of staged) this.register(entry);
    const positions = this.positions();
    const batch = this.describe(record);
    const jobs = batch.jobIds.map((id) => this.copy(this.entries.get(id)!.job, positions));
    this.emit({ type: 'pdfTranslationQueue', revision: ++this.version, batch, jobs });
    this.schedule();
    return batch;
  }

  private counts(record: BatchRecord): PdfTranslationCounts {
    const counts: PdfTranslationCounts = {
      total: record.batch.jobIds.length, queued: 0, running: 0, completed: 0,
      skipped: 0, failed: 0, cancelled: 0, processed: 0,
    };
    for (const id of record.batch.jobIds) {
      const job = this.entries.get(id)!.job;
      if (['running', 'cancelling', 'saving'].includes(job.status)) counts.running++;
      else counts[job.status as 'queued' | 'completed' | 'skipped' | 'failed' | 'cancelled']++;
    }
    counts.processed = counts.completed + counts.skipped + counts.failed + counts.cancelled;
    return counts;
  }

  private describe(record: BatchRecord): PdfTranslationBatch {
    const counts = this.counts(record);
    const status = translationBatchStatus(counts, record.cancelRequested);
    return { ...record.batch, paperIds: [...record.batch.paperIds], jobIds: [...record.batch.jobIds], counts, status };
  }

  snapshot(): { jobs: PdfTranslationJob[]; batches: PdfTranslationBatch[] } {
    const positions = this.positions();
    return {
      jobs: [...this.entries.values()].map(({ job }) => this.copy(job, positions)),
      batches: [...this.batches.values()].reverse().map((record) => this.describe(record)),
    };
  }

  private cancelEntry(entry: TranslationQueueEntry): void {
    if (entry.job.status === 'queued') {
      this.update(entry, { status: 'cancelled', stage: '已取消' });
    } else if (entry.job.status === 'running' || entry.job.status === 'cancelling') {
      this.update(entry, { status: 'cancelling', stage: '正在取消' });
      this.active.get(entry.job.id)?.controller.abort();
    }
  }

  cancel(paperId: string, jobId: string): void {
    const entry = this.entries.get(jobId);
    if (!entry || entry.job.paperId !== paperId ||
        !['queued', 'running', 'cancelling'].includes(entry.job.status)) {
      throw statusError('没有可取消的翻译任务。', 409);
    }
    this.cancelEntry(entry);
    this.schedule();
  }

  private forgetJobs(ids: string[]): void {
    const affected = new Set<string>();
    for (const id of ids) {
      const { paperId } = this.entries.get(id)!.job;
      this.entries.delete(id);
      if (this.lastByPaper.get(paperId) === id) {
        affected.add(paperId);
        this.lastByPaper.delete(paperId);
      }
    }
    for (const { job } of this.entries.values()) {
      if (affected.has(job.paperId) && job.reason !== '已在翻译队列中') this.lastByPaper.set(job.paperId, job.id);
    }
  }

  deleteJob(id: string): Promise<void> {
    return this.admit(async () => {
      const job = this.entries.get(id)?.job;
      if (!job || job.batchId) throw statusError('单篇翻译记录不存在。', 404);
      if (activeTranslationJob(job) || this.active.has(id)) throw statusError('请等待单篇翻译结束后再删除记录。', 409);
      await this.history?.deleteRecord('deleteJob', id);
      this.forgetJobs([id]);
      this.emit({ type: 'pdfTranslationQueue', revision: ++this.version, deletedJobId: id });
    });
  }

  deleteBatch(id: string): Promise<void> {
    return this.admit(async () => {
      const record = this.batches.get(id);
      if (!record) throw statusError('翻译批次不存在。', 404);
      for (const jobId of record.batch.jobIds) {
        if (activeTranslationJob(this.entries.get(jobId)!.job) || this.active.has(jobId)) {
          throw statusError('请等待翻译批次结束后再删除记录。', 409);
        }
      }
      await this.history?.deleteRecord('deleteBatch', id);
      this.batches.delete(id);
      this.requests.delete(record.batch.requestId);
      this.forgetJobs(record.batch.jobIds);
      this.emit({ type: 'pdfTranslationQueue', revision: ++this.version, deletedBatchId: id });
    });
  }

  cancelBatch(id: string): void {
    const record = this.batches.get(id);
    if (!record) throw statusError('翻译批次不存在。', 404);
    const entries = record.batch.jobIds.map((jobId) => this.entries.get(jobId)!);
    if (entries.some(({ job }) => activeTranslationJob(job))) {
      if (!record.cancelRequested) {
        record.cancelRequested = true;
        this.history?.cancelled(id);
        this.emit({ type: 'pdfTranslationQueue', revision: ++this.version, cancelledBatchId: id });
      }
      for (const entry of entries) this.cancelEntry(entry);
      this.schedule();
    }
  }

  private canLaunch(): boolean {
    return this.pipeline ? !this.preparing : this.active.size < PDF_TRANSLATION_CONCURRENCY;
  }

  private async beginTranslation(entry: TranslationQueueEntry, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (!this.pipeline) return;
    if (this.active.size > PDF_TRANSLATION_CONCURRENCY) {
      this.update(entry, { stage: '解析就绪，等候翻译模型' });
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', resolveWait, { once: true });
        function resolveWait() { resolve(); }
        this.wakePrepared = () => { signal.removeEventListener('abort', resolveWait); resolve(); };
      });
      this.wakePrepared = undefined;
    }
    signal.throwIfAborted();
    this.preparing = undefined;
    this.schedule();
  }

  private schedule(): void {
    if (this.closed || !this.canLaunch() || this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      while (!this.closed && this.canLaunch()) {
        const entry = this.pending.shift();
        if (!entry) break;
        if (entry.job.status === 'queued') this.launch(entry);
      }
    });
  }

  private launch(entry: TranslationQueueEntry): void {
    const controller = new AbortController();
    if (this.pipeline) this.preparing = entry.job.id;
    const done = Promise.resolve().then(() => this.run(entry, controller.signal,
      () => this.beginTranslation(entry, controller.signal)))
      .catch((error: unknown) => {
        this.update(entry, {
          status: controller.signal.aborted ? 'cancelled' : 'failed',
          stage: controller.signal.aborted ? '已取消' : '翻译失败',
          error: controller.signal.aborted ? undefined : errorMessage(error).slice(0, 300),
        });
      }).finally(() => {
        this.active.delete(entry.job.id);
        if (this.preparing === entry.job.id) this.preparing = undefined;
        else this.wakePrepared?.();
        this.schedule();
      });
    this.active.set(entry.job.id, { entry, controller, done });
    this.update(entry, { status: 'running', stage: '准备翻译' });
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.admissions;
    for (const entry of this.pending) if (entry.job.status === 'queued') this.cancelEntry(entry);
    const active = [...this.active.values()];
    for (const { entry } of active) this.cancelEntry(entry);
    await Promise.all(active.map(({ done }) => done));
    await this.history?.flush();
  }
}
