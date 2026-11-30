/**
 * The old location-capture branch carried a stray
 * `capture/antispoof-classifier.ts`: work in progress from another branch
 * that imports `onnxruntime-web`, which is not a dependency of this SDK, so
 * it breaks the type check and would pull a heavy runtime dependency into a
 * package that ships with none. It must not come back with the location
 * capture kind.
 */

import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const SRC = join(__dirname, '..');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === '__tests__' ? [] : sourceFiles(path);
    return /\.tsx?$/.test(name) ? [path] : [];
  });
}

describe('the stray antispoof classifier stays out', () => {
  it('has no capture/antispoof-classifier module', () => {
    expect(existsSync(join(SRC, 'capture', 'antispoof-classifier.ts'))).toBe(false);
    expect(sourceFiles(SRC).filter((f) => /antispoof-classifier/.test(f))).toEqual([]);
  });

  it('imports neither it nor onnxruntime-web anywhere in the SDK source', () => {
    const offenders = sourceFiles(SRC).filter((f) => /from\s+['"][^'"]*(antispoof-classifier|onnxruntime-web)['"]|import\(\s*['"][^'"]*(antispoof-classifier|onnxruntime-web)['"]/.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('keeps the SDK free of runtime dependencies', () => {
    const pkg = JSON.parse(readFileSync(join(SRC, '..', 'package.json'), 'utf8')) as { dependencies?: Record<string, string> };
    expect(Object.keys(pkg.dependencies ?? {})).toEqual([]);
  });
});
