import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { resolvePython } from '../../src/lib/python.js';
import { libraryDbSync } from '../../src/lib/libraryDb.js';
import type { JobRecord } from '../../src/lib/jobs.js';

export const fixtureScript = path.resolve('app/workbench/test/helpers/sqlite_fixture.py');
export function seed(root: string, kind: 'catalog' | 'batch' | 'mismatch', value: unknown): void {
  execFileSync(resolvePython(), [fixtureScript, root, kind], {
    input: JSON.stringify(value), windowsHide: true, env: { ...process.env, PYTHONUTF8: '1' },
  });
}
export function jobs(root: string): JobRecord[] { return libraryDbSync(root, 'jobs.read'); }
