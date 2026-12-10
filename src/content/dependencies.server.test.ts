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

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { collectModuleGraph, installedPackages, parseImports } from './dependencies.server';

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
      'const r = __require("pkg-cjs");',
      " * var Props = require('ReactPropTypes');",
      "const n = require('node:os');",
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
      'pkg-cjs',
    ]);
  });

  it('lists the imports written with comments', () => {
    expect(parseImports("import {\n  a, // why\n} from './a.ts'")).toEqual(['./a.ts']);
    expect(parseImports("import { a /* x */ } from './b.ts'")).toEqual(['./b.ts']);
    expect(parseImports("import(/* @vite-ignore */ 'pkg')")).toEqual(['pkg']);
    expect(parseImports("import(\n  // why\n  'pkg-line',\n)")).toEqual(['pkg-line']);
    expect(parseImports("import('pkg-json', { with: { type: 'json' } })")).toEqual(['pkg-json']);
  });

  it('stops a type-only statement at the next statement', () => {
    expect(parseImports("export type {\n  A,\n}\nimport { c } from './c.ts'")).toEqual(['./c.ts']);
    expect(parseImports("export type { V } from 'types-export'\nimport { d } from './d.ts'")).toEqual(['./d.ts']);
    expect(parseImports("import type { T } from 'types-only'\nexport { e } from './e.ts'")).toEqual(['./e.ts']);
    expect(parseImports("import type {\n  T,\n}\nexport * from './f.ts'")).toEqual(['./f.ts']);
  });
});

describe('the modules of the documentation pipeline', () => {
  it('resolve all their imports', () => {
    const entry = resolve('src/content/docs.server.ts');
    const graph = collectModuleGraph(entry);
    expect(graph.unresolved).toEqual([]);
    expect(installedPackages(graph.packages, entry).unresolved).toEqual([]);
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

function writePackage(dir: string, manifest: Record<string, unknown>): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ ...manifest, type: 'module', exports: { '.': './index.js', './sub': './sub.js' } })
  );
  writeFileSync(join(dir, 'index.js'), '');
  writeFileSync(join(dir, 'sub.js'), '');
}

function link(target: string, path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path, 'dir');
}

describe('installedPackages', () => {
  let root = '';

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'perses-website-packages-'));
    const store = join(root, 'node_modules/.pnpm');
    writePackage(join(store, 'a@1.0.0/node_modules/a'), {
      name: 'a',
      version: '1.0.0',
      dependencies: { b: '^2.0.0' },
      optionalDependencies: { 'not-installed': '^1.0.0' },
      peerDependencies: { react: '^19.0.0', typescript: '*' },
      peerDependenciesMeta: { typescript: { optional: true } },
    });
    writePackage(join(store, 'b@2.0.0/node_modules/b'), { name: 'b', version: '2.0.0' });
    link('../../b@2.0.0/node_modules/b', join(store, 'a@1.0.0/node_modules/b'));
    writePackage(join(store, 'react@19.0.0/node_modules/react'), { name: 'react', version: '19.0.0' });
    link('../../react@19.0.0/node_modules/react', join(store, 'a@1.0.0/node_modules/react'));
    writePackage(join(root, 'node_modules/typescript'), { name: 'typescript', version: '7.0.0' });
    writePackage(join(root, 'node_modules/c'), { name: 'c', version: '3.0.0' });
    link('.pnpm/a@1.0.0/node_modules/a', join(root, 'node_modules/a'));
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src/entry.ts'), '');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('lists the imported packages and their dependencies', () => {
    expect(installedPackages(['a', 'a/sub'], join(root, 'src/entry.ts'))).toEqual({
      packages: ['a@1.0.0', 'b@2.0.0', 'react@19.0.0'],
      resolutions: [
        'a > a@1.0.0(react@19.0.0)',
        'a/sub > a@1.0.0(react@19.0.0)',
        'a@1.0.0(react@19.0.0) > b@2.0.0',
        'a@1.0.0(react@19.0.0) > react@19.0.0',
      ],
      unresolved: [],
    });
  });

  it('reports the packages that are not installed', () => {
    expect(installedPackages(['a', 'missing-pkg'], join(root, 'src/entry.ts')).unresolved).toEqual(['missing-pkg']);
  });

  it('leaves out the type declarations', () => {
    writePackage(join(root, 'node_modules/.pnpm/a@1.0.0/node_modules/a'), {
      name: 'a',
      version: '1.0.0',
      dependencies: { b: '^2.0.0', '@types/a': '^1.0.0' },
    });
    // Not followed: the dependencies of a declaration package are not listed either.
    writePackage(join(root, 'node_modules/@types/a'), {
      name: '@types/a',
      version: '1.0.0',
      dependencies: { c: '^3.0.0' },
    });
    expect(installedPackages(['a', '@types/a'], join(root, 'src/entry.ts'))).toMatchObject({
      packages: ['a@1.0.0', 'b@2.0.0'],
      unresolved: [],
    });
  });

  it('changes when a dependency is upgraded', () => {
    writePackage(join(root, 'node_modules/.pnpm/b@2.0.0/node_modules/b'), { name: 'b', version: '2.0.1' });
    expect(installedPackages(['a'], join(root, 'src/entry.ts')).packages).toContain('b@2.0.1');
  });

  it('tells apart a dependency resolved to another installed version', () => {
    // a uses b@2.0.0 and d uses b@3.0.0, then the other way around: the same versions are installed.
    const store = join(root, 'node_modules/.pnpm');
    writePackage(join(store, 'b@3.0.0/node_modules/b'), { name: 'b', version: '3.0.0' });
    writePackage(join(store, 'd@1.0.0/node_modules/d'), { name: 'd', version: '1.0.0', dependencies: { b: '*' } });
    link('../../b@3.0.0/node_modules/b', join(store, 'd@1.0.0/node_modules/b'));
    link('.pnpm/d@1.0.0/node_modules/d', join(root, 'node_modules/d'));
    const before = installedPackages(['a', 'd'], join(root, 'src/entry.ts'));

    rmSync(join(store, 'a@1.0.0/node_modules/b'));
    link('../../b@3.0.0/node_modules/b', join(store, 'a@1.0.0/node_modules/b'));
    rmSync(join(store, 'd@1.0.0/node_modules/b'));
    link('../../b@2.0.0/node_modules/b', join(store, 'd@1.0.0/node_modules/b'));
    const after = installedPackages(['a', 'd'], join(root, 'src/entry.ts'));

    expect(after.packages).toEqual(before.packages);
    expect(after.resolutions).not.toEqual(before.resolutions);
  });

  it('tells apart the instances of a package installed with other peers', () => {
    // Two instances of p@1.0.0, with react 19.0.0 and 19.1.0: the code uses one and e the other, then the reverse.
    const store = join(root, 'node_modules/.pnpm');
    writePackage(join(store, 'react@19.1.0/node_modules/react'), { name: 'react', version: '19.1.0' });
    for (const react of ['19.0.0', '19.1.0']) {
      const instance = join(store, `p@1.0.0_react@${react}`);
      writePackage(join(instance, 'node_modules/p'), { name: 'p', version: '1.0.0', peerDependencies: { react: '*' } });
      link(`../../react@${react}/node_modules/react`, join(instance, 'node_modules/react'));
    }
    writePackage(join(store, 'e@1.0.0/node_modules/e'), { name: 'e', version: '1.0.0', dependencies: { p: '*' } });
    link('.pnpm/e@1.0.0/node_modules/e', join(root, 'node_modules/e'));
    const use = (code: string, e: string) => {
      rmSync(join(root, 'node_modules/p'), { force: true });
      link(`.pnpm/p@1.0.0_react@${code}/node_modules/p`, join(root, 'node_modules/p'));
      rmSync(join(store, 'e@1.0.0/node_modules/p'), { force: true });
      link(`../../p@1.0.0_react@${e}/node_modules/p`, join(store, 'e@1.0.0/node_modules/p'));
      return installedPackages(['p', 'e'], join(root, 'src/entry.ts'));
    };
    const before = use('19.0.0', '19.1.0');
    const after = use('19.1.0', '19.0.0');

    expect(after.packages).toEqual(before.packages);
    expect(before.resolutions).toContain('p > p@1.0.0(react@19.0.0)');
    expect(after.resolutions).toContain('p > p@1.0.0(react@19.1.0)');
  });
});
