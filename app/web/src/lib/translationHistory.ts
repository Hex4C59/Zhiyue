import { execFile } from 'node:child_process';
import path from 'node:path';
import type { PdfTranslationJob } from '../../shared/pdfTranslation.js';
import { appPaths } from './appPaths.js';
import type { BatchRecord } from './pdfTranslationQueue.js';

export interface HistorySnapshot { jobs: PdfTranslationJob[]; batches: BatchRecord[] }

/** 历史按任务增量写入。一次受理与后台状态刷新共用串行通道。 */
export class TranslationHistory {
  private tail = Promise.resolve();
  private pending = new Map<string, PdfTranslationJob>();
  private cancellations = new Set<string>();
  private timer?: NodeJS.Timeout;
  failure?: Error;

  constructor(private readonly root: string, private readonly python: string) {}

  private invoke<T>(action: string, payload: unknown): Promise<T> {
    return new Promise((resolve, reject) => {
      const script = path.join(appPaths().pythonDir, 'translation_history.py');
      const child = execFile(this.python, [script, this.root, action], {
        windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      }, (error, stdout, stderr) => {
        if (error) return reject(new Error(stderr.trim() || error.message));
        try { resolve(JSON.parse(stdout) as T); } catch (cause) { reject(cause); }
      });
      child.stdin!.on('error', reject);
      child.stdin!.end(JSON.stringify(payload));
    });
  }

  load(): Promise<HistorySnapshot & { diagnostics: [string, string][] }> { return this.invoke('load', {}); }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const result = this.tail.then(operation);
    this.tail = result.catch(() => {});
    return result;
  }

  admit(jobs: PdfTranslationJob[], batch?: BatchRecord): Promise<void> {
    return this.enqueue(() => this.invoke('save', { jobs, batches: batch ? [batch] : [] }));
  }

  async deleteRecord(action: 'deleteBatch' | 'deleteJob', id: string): Promise<void> {
    await this.flush();
    await this.enqueue(() => this.invoke(action, { id }));
  }

  changed(job: PdfTranslationJob): void {
    this.pending.set(job.id, { ...job });
    this.schedule();
  }

  cancelled(id: string): void { this.cancellations.add(id); this.schedule(); }

  private schedule(): void {
    this.timer ??= setTimeout(() => {
      void this.flush().catch((error) => console.error('翻译历史写入失败', error.message));
    }, 25);
  }

  flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    return this.enqueue(async () => {
      const jobs = this.pending;
      const cancelled = this.cancellations;
      if (!jobs.size && !cancelled.size) return;
      this.pending = new Map();
      this.cancellations = new Set();
      try {
        await this.invoke('save', { update: true, jobs: [...jobs.values()], cancelled: [...cancelled] });
        this.failure = undefined;
      } catch (error) {
        for (const [id, job] of jobs) if (!this.pending.has(id)) this.pending.set(id, job);
        for (const id of cancelled) this.cancellations.add(id);
        this.failure = error as Error;
        throw error;
      }
    });
  }
}
