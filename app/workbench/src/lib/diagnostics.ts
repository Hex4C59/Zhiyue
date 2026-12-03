import type { IncomingMessage } from 'node:http';
import type { DiagnosticEntry } from '../../shared/diagnostics.js';
import { errorMessage, httpStatus, statusError } from './errors.js';
import { libraryDb } from './libraryDb.js';
import { redactLog } from './logText.js';

type NewEntry = Omit<DiagnosticEntry, 'id' | 'createdAt'> & { createdAt: string };
interface Pending { entry: NewEntry; resolve: () => void; reject: (cause: unknown) => void }

// 只记录路由的固定段。会话、附件、未知路径段以及查询参数可能来自用户输入。
const routeWords = new Set((
  'abstracts backfill agents pi settings key remove model thinking compaction skills reload connect manage commands ' +
  'terminal quit chats messages interrupt folder-actions classify-proposals note-drafts approvals translations status ' +
  'batches jobs delete cancel library categories rename papers move translation file markdown asset publication ' +
  'preview text-layer notes save text uploads import downloads action catalog refresh events ui health'
).split(' '));

function summary(value: string): string {
  const firstLine = value.slice(0, 2048).split(/[\r\n\u2028\u2029]/, 1)[0] ?? '';
  return redactLog(firstLine).replace(/《[^》]*(?:》|$)/g, '《题名已隐藏》')
    .replace(/(['"])(?:[a-z]:[\\/]|[\\/])[^'"\r\n]*\1/gi, '[路径已隐藏]')
    .replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 500).replace(/[\uD800-\uDFFF]/gu, '\uFFFD');
}

export class DiagnosticLog {
  private pending: Pending[] = [];
  private writing = false;
  private latest: Promise<void> = Promise.resolve();

  constructor(private readonly root: string) {}

  // 每个调用等自己所在批次提交后才返回。并发错误共用一个 Python 写事务，拥塞不会无限启动子进程。
  private append(entry: NewEntry): Promise<void> {
    if (this.pending.length >= 300) return Promise.reject(statusError('诊断日志写入繁忙。', 503));
    const saved = new Promise<void>((resolve, reject) => {
      this.pending.push({ entry, resolve, reject });
    });
    if (!this.writing) {
      this.writing = true;
      queueMicrotask(() => { void this.drain(); });
    }
    // 读请求只等发起时已经入队的这批；后续持续上报的错误不会饿死查看入口。
    this.latest = saved.catch(() => {});
    return saved;
  }

  private async drain(): Promise<void> {
    while (this.pending.length) {
      const batch = this.pending.splice(0);
      try {
        await libraryDb(this.root, 'diagnostics.append', { entries: batch.map(item => item.entry) });
        for (const item of batch) item.resolve();
      } catch (cause) {
        for (const item of batch) item.reject(cause);
      }
    }
    this.writing = false;
  }

  async http(req: IncomingMessage, status: number, cause: unknown): Promise<void> {
    const path = (req.url ?? '').split(/[?#]/, 1)[0] ?? '';
    if (!path.startsWith('/api/') || path === '/api/diagnostics') return;
    const route = path.slice(5).split('/').slice(0, 6).map(part => routeWords.has(part) ? part : ':id').join('/');
    const method = ['GET', 'HEAD', 'POST', 'PATCH', 'DELETE'].includes(req.method ?? '') ? req.method : 'HTTP';
    // 密钥设置的上游错误可能直接回显提交值，此入口只保存状态和操作名。
    const message = route.startsWith('agents/pi/settings/key') ? '设置模型密钥时请求失败。' : summary(errorMessage(cause));
    try {
      await this.append({ createdAt: new Date().toISOString(), source: 'http',
        level: httpStatus(cause, 500) >= 500 ? 'error' : 'warning', context: `${method} /api/${route}`,
        status, message: message || `HTTP ${status}` });
    } catch (failure) {
      // 写库失败时仍返回原接口错误。stderr 交给桌面外壳，避免在此再次写诊断日志。
      console.error('诊断日志写入失败', summary(errorMessage(failure)));
    }
  }

  async frontend(body: Record<string, unknown>): Promise<void> {
    const { kind, message } = body;
    if ((kind !== 'vue' && kind !== 'error' && kind !== 'unhandledrejection') ||
        typeof message !== 'string' || !message.trim() || message.length > 500) throw statusError('界面诊断格式无效。');
    await this.append({ createdAt: new Date().toISOString(), level: 'error', source: 'frontend',
      context: kind, status: null, message: summary(message) || '界面运行异常。' });
  }

  async list(): Promise<DiagnosticEntry[]> {
    await this.latest;
    const entries = await libraryDb<DiagnosticEntry[]>(this.root, 'diagnostics.read');
    // 历史任务也通过此入口显示；读取时按相同的规则处理旧版工具写入的内容。
    return entries.map(item => ({ ...item, context: summary(item.context), message: summary(item.message),
      ...(item.review && { review: { ...item.review, summary: summary(item.review.summary),
        evidence: summary(item.review.evidence) } }),
    }));
  }

  async flush(): Promise<void> { await this.latest; }
}
