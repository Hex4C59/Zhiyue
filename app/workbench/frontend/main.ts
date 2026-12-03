import { createApp, version, type App } from 'vue';
import Workspace from './Workspace.vue';
import { json } from './lib/content';
import { createWorkspace } from './lib/workspace';
import type { CreateWorkspaceOptions, WorkspaceApi } from './lib/workspace';

export { createWorkspace } from './lib/workspace';
export type { CreateWorkspaceOptions, WorkspaceApi } from './lib/workspace';

export interface MountedWorkspace {
  app: ReturnType<typeof createApp>;
  workspace: WorkspaceApi;
  ready: Promise<void>;
  version: string;
  unmount: () => void;
}

function installErrorReporting(app: App, workspace: WorkspaceApi): void {
  const lifecycle = new window.AbortController();
  let dispatching = false;

  function report(kind: 'vue' | 'error' | 'unhandledrejection', reason: unknown): void {
    if (dispatching || lifecycle.signal.aborted) return;
    dispatching = true;
    try {
      // 只取消息首行，其他拒绝原因可能直接包含请求对象。
      const detail = reason && typeof reason === 'object' && 'message' in reason ? reason.message : reason;
      const line = typeof detail === 'string' ? detail.slice(0, 500).split(/[\r\n\u2028\u2029]/, 1)[0].trim() : '';
      const message = line || '未提供错误消息';
      void workspace.api('/api/diagnostics', json('POST', { kind, message })).catch(() => {});
    } catch {
      // 读取非标准异常的消息或调用自定义 API 时也可能同步抛错。
    } finally {
      // 只拦截同步重入，在途请求期间发生的独立异常仍可上报。
      dispatching = false;
    }
  }

  app.config.errorHandler = (error) => {
    console.error(error);
    report('vue', error);
  };
  const { signal } = lifecycle;
  window.addEventListener('error', (event) => report('error', event.message || event.error), { signal });
  window.addEventListener('unhandledrejection', (event) => report('unhandledrejection', event.reason), { signal });
  app.onUnmount(() => {
    lifecycle.abort();
    app.config.errorHandler = undefined;
  });
}

export function mountWorkspace(target: Element | string, options: CreateWorkspaceOptions = {}): MountedWorkspace {
  const workspace = createWorkspace(options);
  const app = createApp(Workspace, { workspace });
  installErrorReporting(app, workspace);
  app.mount(target as Element);
  const ready = workspace.start();
  return { app, workspace, ready, version, unmount: () => app.unmount() };
}

if (typeof document !== 'undefined' && document.querySelector('#app')) mountWorkspace('#app');
