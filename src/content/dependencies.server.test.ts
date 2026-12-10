// Copyright The Perses Authors
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// https://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { collectModuleGraph, parseImports } from './dependencies.server';

describe('parseImports', () => {
  it('lists the runtime imports', () => {
    const code = [
      "import { a } from 'pkg-a';",
      "import type { T } from 'types-only';",
      'import { type U, b } from "pkg-b";',
      "import {\n  c,\n  d,\n} from '@scope/pkg-c/sub';",
      "import 'side-effect';",
      "export { e } from './local.ts';",
      "export * from '../other.ts';",
      "export type { V } from 'types-export';",
      "const lazy = await import('pkg-lazy');",
      'import{min}from"pkg-min";',
      "import { readFileSync } from 'node:fs';",
      "import path from 'path';",
      "import { again } from 'pkg-a';",
    ].join('\n');
    expect(parseImports(code)).toEqual([
      'pkg-a',
      'pkg-b',
      '@scope/pkg-c/sub',
      'side-effect',
      './local.ts',
      '../other.ts',
      'pkg-lazy',
      'pkg-min',
    ]);
  });
});

describe('collectModuleGraph', () => {
  let root = '';

  function write(path: string, content: string): void {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it('follows the relative imports from the entry', () => {
    root = mkdtempSync(join(tmpdir(), 'perses-website-graph-'));
    write('content/entry.ts', "import { a } from './a.ts';\nimport x from 'pkg-x';");
    write(
      'content/a.ts',
      "import { b } from '../utils/b.ts';\nimport type { T } from 'types-only';\nimport { c } from './c';\nimport y from 'pkg-y';"
    );
    write('content/c.ts', 'export const c = 1;');
    write('utils/b.ts', "import { entry } from '../content/entry.ts';\nimport { m } from './missing.ts';");
    write('content/unrelated.ts', "import z from 'pkg-z';");

    expect(collectModuleGraph(join(root, 'content/entry.ts'))).toEqual({
      files: [
        join(root, 'content/a.ts'),
        join(root, 'content/c.ts'),
        join(root, 'content/entry.ts'),
        join(root, 'utils/b.ts'),
      ],
      packages: ['pkg-x', 'pkg-y'],
      unresolved: [`${join(root, 'utils/b.ts')}: ./missing.ts`],
    });
  });

  it('reports a missing entry', () => {
    root = mkdtempSync(join(tmpdir(), 'perses-website-graph-'));
    const entry = join(root, 'content/entry.ts');
    expect(collectModuleGraph(entry)).toEqual({ files: [], packages: [], unresolved: [entry] });
  });
});
