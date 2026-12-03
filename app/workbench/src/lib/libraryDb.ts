import { execFile, execFileSync } from 'node:child_process';
import path from 'node:path';
import { appPaths } from './appPaths.js';
import { resolvePython } from './python.js';

const options = {
  encoding: 'utf8' as const, windowsHide: true, maxBuffer: 64 * 1024 * 1024,
  env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
};
function args(root: string, operation: string): string[] {
  return [path.join(appPaths().pythonDir, 'library_store.py'), root, operation];
}

export function libraryDbSync<T>(root: string, operation: string, payload: unknown = {}): T {
  const result = execFileSync(resolvePython(), args(root, operation), { ...options, input: JSON.stringify(payload) });
  return JSON.parse(result) as T;
}

export function libraryDb<T>(root: string, operation: string, payload: unknown = {}): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = execFile(resolvePython(), args(root, operation), options, (error, stdout, stderr) => {
      if (error) return reject(new Error(stderr.trim() || error.message));
      try { resolve(JSON.parse(stdout) as T); } catch (cause) { reject(cause); }
    });
    child.stdin!.on('error', reject);
    child.stdin!.end(JSON.stringify(payload));
  });
}
