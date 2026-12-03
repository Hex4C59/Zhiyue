import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface AppPaths {
  workbenchRoot: string;
  publicDir: string;
  distDir: string;
  pythonDir: string;
  templatesDir: string;
}

// 编译后服务位于 build/app/workbench/src（源码开发）或 runtime/app/workbench/src（安装版），
// 静态资源、Python 辅助脚本和文献库模板按 工作台根目录定位，避免依赖编译输出的相对层级。
function findWorkbenchRoot(): string {
  let directory = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    for (const candidate of [path.join(directory, 'workbench'), path.join(directory, 'app', 'workbench')]) {
      if (existsSync(path.join(candidate, 'public', 'index.html'))) return candidate;
    }
    const parent = path.dirname(directory);
    if (parent === directory) throw new Error('无法定位前端静态资源目录。');
    directory = parent;
  }
}

let cached: AppPaths | undefined;

export function appPaths(): AppPaths {
  if (!cached) {
    const workbenchRoot = findWorkbenchRoot();
    cached = {
      workbenchRoot,
      publicDir: path.join(workbenchRoot, 'public'),
      distDir: path.join(workbenchRoot, 'dist'),
      pythonDir: path.join(workbenchRoot, 'python'),
      templatesDir: path.join(path.dirname(workbenchRoot), 'templates'),
    };
  }
  return cached;
}
