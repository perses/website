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

import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  codeFingerprint,
  pageCacheKey,
  pruneRenderCache,
  readCacheEntry,
  renderCacheDir,
  renderCacheStats,
  serverBuildFingerprint,
  writeCacheEntry,
} from './render-cache.server';

describe('render cache entries', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'perses-website-render-cache-'));
    vi.stubEnv('WEBSITE_ROOT', root);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it('reads the entries written before', () => {
    const { reused, rendered } = renderCacheStats();
    const before = { reused: reused.pages, rendered: rendered.pages };

    expect(readCacheEntry('pages', 'abc')).toBeUndefined();
    writeCacheEntry('pages', 'abc', '<html></html>');
    expect(readCacheEntry('pages', 'abc')).toBe('<html></html>');
    expect(readCacheEntry('markdown', 'abc')).toBeUndefined();

    expect(renderCacheStats().reused.pages - before.reused).toBe(1);
    expect(renderCacheStats().rendered.pages - before.rendered).toBe(1);
  });

  it('removes the entries that were not used since the given time', () => {
    writeCacheEntry('pages', 'unused', 'unused');
    writeCacheEntry('markdown', 'used', '{}');
    const old = new Date(Date.now() - 60_000);
    utimesSync(join(renderCacheDir(), 'pages', 'unused.html'), old, old);
    utimesSync(join(renderCacheDir(), 'markdown', 'used.json'), old, old);
    const since = Date.now() - 10_000;

    expect(readCacheEntry('markdown', 'used')).toBe('{}');
    expect(pruneRenderCache(since)).toBe(1);

    expect(existsSync(join(renderCacheDir(), 'pages', 'unused.html'))).toBe(false);
    expect(readCacheEntry('markdown', 'used')).toBe('{}');
  });

  it('continues without the cache when an entry cannot be written', () => {
    mkdirSync(renderCacheDir(), { recursive: true });
    // A file in place of the directory of the entries makes every write fail, even for root.
    writeFileSync(join(renderCacheDir(), 'pages'), '');

    expect(() => writeCacheEntry('pages', 'abc', '<html></html>')).not.toThrow();
    expect(readCacheEntry('pages', 'abc')).toBeUndefined();
  });

  it('continues to prune the other entries when an entry cannot be removed', () => {
    writeCacheEntry('pages', 'unused', 'unused');
    // A directory in place of an entry can't be removed by the pruning, even for root.
    const blocking = join(renderCacheDir(), 'pages', 'blocking.html');
    mkdirSync(blocking);
    writeFileSync(join(blocking, 'file'), '');
    const old = new Date(Date.now() - 60_000);
    utimesSync(join(renderCacheDir(), 'pages', 'unused.html'), old, old);
    utimesSync(blocking, old, old);

    expect(pruneRenderCache(Date.now() - 10_000)).toBe(1);
    expect(existsSync(join(renderCacheDir(), 'pages', 'unused.html'))).toBe(false);
  });
});

function pageWithToJSON(title: string) {
  const page = { title };
  Object.defineProperty(page, 'toJSON', { value: () => 'constant' });
  return { loaderData: { page } };
}

// The declaration of the prerendered paths, as written by React Router in the server build.
function prerender(paths: string[]): string {
  return `var prerender = [\n${paths.map((path) => `\t${JSON.stringify(path)}`).join(',\n')}\n];`;
}

// Writes flat packages in node_modules, each with a manifest and an entry point.
function writePackages(root: string, packages: Record<string, string>) {
  for (const [name, version] of Object.entries(packages)) {
    const dir = join(root, 'node_modules', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version, type: 'module', exports: './index.js' }));
    writeFileSync(join(dir, 'index.js'), 'export default 1;');
  }
}

// A lockfile with the two YAML documents written by pnpm (the package manager, then the dependencies), with a patch of
// pkg-a in the second one, and an optional part that is not the patch.
function lockfileWithPatch(hash: string, other = ''): string {
  return [
    '---',
    "lockfileVersion: '9.0'",
    'importers: {}',
    '---',
    "lockfileVersion: '9.0'",
    'patchedDependencies:',
    '  pkg-a@1.0.0:',
    `    hash: ${hash}`,
    '    path: patches/pkg-a@1.0.0.patch',
    other,
  ].join('\n');
}

function manifest(name: string, version: string, dependencies: Record<string, string> = {}): string {
  return JSON.stringify({ name, version, type: 'module', exports: './index.js', dependencies });
}

describe('codeFingerprint', () => {
  const roots: string[] = [];

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true }));
  });

  function website(files: Record<string, string>, packages: Record<string, string> = {}) {
    const root = mkdtempSync(join(tmpdir(), 'perses-website-code-'));
    roots.push(root);
    vi.stubEnv('WEBSITE_ROOT', root);
    writePackages(root, packages);
    // Written after the packages, so a file can replace the manifest of a package.
    for (const [path, contents] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), contents);
    }
  }

  const base = {
    'src/content/docs.server.ts': "import { r } from './markdown.ts';\nimport p from 'pkg-md';",
    'src/content/markdown.ts': 'export const r = 1;',
    'src/content/blog.server.ts': "import f from 'pkg-blog';",
    'website.yaml': 'docs: {}',
    'pnpm-lock.yaml': "lockfileVersion: '9.0'",
  };
  const basePackages = { 'pkg-md': '1.0.0', 'pkg-blog': '1.0.0', vitest: '5.0.0' };

  const fp = (files: Record<string, string> = {}, packages: Record<string, string> = {}) => {
    website({ ...base, ...files }, { ...basePackages, ...packages });
    return codeFingerprint('src/content/docs.server.ts', ['website.yaml']);
  };

  // The entry imports pkg-md and pkg-other, which each use their own copy of pkg-x, at the given versions.
  const withCopies = (md: string, other: string) =>
    fp(
      {
        'src/content/docs.server.ts': "import p from 'pkg-md';\nimport o from 'pkg-other';",
        'node_modules/pkg-md/package.json': manifest('pkg-md', '1.0.0', { 'pkg-x': '*' }),
        'node_modules/pkg-md/node_modules/pkg-x/package.json': manifest('pkg-x', md),
        'node_modules/pkg-other/package.json': manifest('pkg-other', '1.0.0', { 'pkg-x': '*' }),
        'node_modules/pkg-other/node_modules/pkg-x/package.json': manifest('pkg-x', other),
      },
      { 'pkg-other': '1.0.0' },
    );

  it('ignores the code and the packages the entry does not import', () => {
    const reference = fp();
    expect(fp({ 'src/content/blog.server.ts': "import f from 'pkg-blog';\nexport const g = 2;" })).toBe(reference);
    expect(fp({}, { 'pkg-blog': '2.0.0', vitest: '6.0.0' })).toBe(reference);
    expect(fp({ 'pnpm-lock.yaml': "lockfileVersion: '9.0'\n# bump" })).toBe(reference);
  });

  it('changes with the modules reached from the entry, the extra paths and their packages', () => {
    const reference = fp();
    expect(fp({ 'src/content/markdown.ts': 'export const r = 2;' })).not.toBe(reference);
    expect(fp({ 'website.yaml': 'docs: { sources: [] }' })).not.toBe(reference);
    expect(fp({}, { 'pkg-md': '1.0.1' })).not.toBe(reference);
  });

  it('changes when a dependency resolves to another installed version', () => {
    // pkg-x 1.0.0 and 2.0.0 are installed in both cases.
    expect(withCopies('1.0.0', '2.0.0')).not.toBe(withCopies('2.0.0', '1.0.0'));
  });

  it('changes with the patches of the dependencies', () => {
    const reference = fp();
    const patched = fp({ 'pnpm-lock.yaml': lockfileWithPatch('abc') });
    expect(patched).not.toBe(reference);
    expect(fp({ 'pnpm-lock.yaml': lockfileWithPatch('def') })).not.toBe(patched);
    expect(fp({ 'pnpm-lock.yaml': lockfileWithPatch('abc', 'snapshots: {}') })).toBe(patched);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('hashes src and the lockfile when an import cannot be resolved', () => {
    const missing = { 'src/content/docs.server.ts': "import p from 'not-installed';" };
    const reference = fp(missing);
    expect(fp({ ...missing, 'pnpm-lock.yaml': "lockfileVersion: '9.0'\n# bump" })).not.toBe(reference);
    expect(fp({ ...missing, 'src/content/blog.server.ts': 'export const g = 2;' })).not.toBe(reference);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('unable to resolve not-installed'));
  });

  it('hashes src and the lockfile when the dependencies cannot be listed', () => {
    const invalid = { 'node_modules/pkg-md/package.json': '{' };
    const reference = fp(invalid);
    expect(fp({ ...invalid, 'pnpm-lock.yaml': "lockfileVersion: '9.0'\n# bump" })).not.toBe(reference);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('unable to list the dependencies ('));
    expect(console.warn).not.toHaveBeenCalledWith(expect.stringContaining('unable to resolve'));
  });

  it('hashes src and the lockfile when the lockfile is invalid', () => {
    const invalid = { 'pnpm-lock.yaml': 'patchedDependencies: [' };
    expect(fp(invalid)).not.toBe(fp({ 'pnpm-lock.yaml': 'patchedDependencies: [ ' }));
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('unable to list the dependencies (invalid '));
  });
});

describe('serverBuildFingerprint', () => {
  const roots: string[] = [];

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true }));
  });

  // Each server build is in `build/server` of its own website root, as the location of the files is hashed too.
  function serverBuild(code: string, packages: Record<string, string> = {}, lockfile = ''): string {
    const root = mkdtempSync(join(tmpdir(), 'perses-website-server-build-'));
    roots.push(root);
    vi.stubEnv('WEBSITE_ROOT', root);
    const dir = join(root, 'build', 'server');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'index.js'), code);
    writePackages(root, packages);
    writeFileSync(join(root, 'pnpm-lock.yaml'), lockfile);
    return dir;
  }

  it('ignores the list of the prerendered paths', () => {
    const reference = serverBuildFingerprint(serverBuild(`var ssr = false;\n${prerender(['/', '/docs/'])}\nexport { prerender };\n`));
    const withNewPost = `var ssr = false;\n${prerender(['/', '/docs/', '/blog/2026/11/03/new-post/'])}\nexport { prerender };\n`;

    expect(serverBuildFingerprint(serverBuild(withNewPost))).toBe(reference);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('changes with the code of the server build', () => {
    const reference = serverBuildFingerprint(serverBuild(`var ssr = false;\n${prerender(['/'])}\nexport { prerender };\n`));

    expect(serverBuildFingerprint(serverBuild(`var ssr = true;\n${prerender(['/'])}\nexport { prerender };\n`))).not.toBe(
      reference,
    );
  });

  it('hashes the whole server build when the list of the prerendered paths is not found', () => {
    const reference = serverBuildFingerprint(serverBuild('var prerender = ["/"].concat(paths);\n'));

    expect(serverBuildFingerprint(serverBuild('var prerender = ["/docs/"].concat(paths);\n'))).not.toBe(reference);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('list of the prerendered paths was not found'));
  });

  it('changes with the version of the packages imported by the server build', () => {
    const code = `import { a } from "pkg-a";\n${prerender(['/'])}\n`;
    expect(serverBuildFingerprint(serverBuild(code, { 'pkg-a': '1.0.0' }))).not.toBe(
      serverBuildFingerprint(serverBuild(code, { 'pkg-a': '1.1.0' })),
    );
  });

  it('ignores the packages and the lockfile the server build does not depend on', () => {
    const code = `import { a } from "pkg-a";\n${prerender(['/'])}\n`;
    expect(serverBuildFingerprint(serverBuild(code, { 'pkg-a': '1.0.0', vitest: '5.0.0' }, 'a'))).toBe(
      serverBuildFingerprint(serverBuild(code, { 'pkg-a': '1.0.0', vitest: '6.0.0' }, 'b')),
    );
  });

  it('changes with the patches of the dependencies', () => {
    const code = `import { a } from "pkg-a";\n${prerender(['/'])}\n`;
    const fp = (lockfile: string) => serverBuildFingerprint(serverBuild(code, { 'pkg-a': '1.0.0' }, lockfile));
    const patched = fp(lockfileWithPatch('abc'));
    expect(patched).not.toBe(fp(''));
    expect(fp(lockfileWithPatch('def'))).not.toBe(patched);
    expect(fp(lockfileWithPatch('abc', 'snapshots: {}'))).toBe(patched);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('hashes the lockfile when a package imported by the server build cannot be resolved', () => {
    const code = `import { a } from "not-installed";\n${prerender(['/'])}\n`;
    expect(serverBuildFingerprint(serverBuild(code, {}, 'a'))).not.toBe(serverBuildFingerprint(serverBuild(code, {}, 'b')));
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('unable to resolve not-installed'));
  });

  it('hashes the lockfile when the packages of the server build cannot be listed', () => {
    const code = `import { a } from "pkg-a";\n${prerender(['/'])}\n`;
    const fp = (lockfile: string) => {
      const dir = serverBuild(code, { 'pkg-a': '1.0.0' }, lockfile);
      writeFileSync(join(dir, '../../node_modules/pkg-a/package.json'), '{');
      return serverBuildFingerprint(dir);
    };
    expect(fp('a')).not.toBe(fp('b'));
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('unable to list the dependencies ('));
    expect(console.warn).not.toHaveBeenCalledWith(expect.stringContaining('unable to resolve'));
  });
});

describe('pageCacheKey', () => {
  const serverBuildDir = join(tmpdir(), 'perses-website-missing-server-build');

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const key = (path: string, status: number, data: unknown) => pageCacheKey(serverBuildDir, path, status, data);
  const data = { loaderData: { 'pages/Layout/Layout': { menu: [{ title: 'Docs', href: '/docs/' }] } } };

  it('is the same for the same page', () => {
    expect(key('/docs/', 200, data)).toBe(key('/docs/', 200, structuredClone(data)));
  });

  it('changes with the path, the status and the data', () => {
    const reference = key('/docs/', 200, data);
    expect(key('/blog/', 200, data)).not.toBe(reference);
    expect(key('/docs/', 404, data)).not.toBe(reference);
    expect(key('/docs/', 200, { loaderData: { 'pages/Layout/Layout': { menu: [] } } })).not.toBe(reference);
    expect(key('/docs/', 200, { ...data, errors: undefined })).not.toBe(reference);
  });

  it('is undefined when the data cannot be serialized exactly', () => {
    expect(key('/docs/', 200, { loaderData: new Map() })).toBeUndefined();
    expect(key('/docs/', 200, { loaderData: { error: new Error('not found') } })).toBeUndefined();
    expect(key('/docs/', 200, { loaderData: { promise: Promise.resolve() } })).toBeUndefined();
    expect(key('/docs/', 200, { loaderData: { callback: () => undefined } })).toBeUndefined();
    expect(key('/docs/', 200, { loaderData: { date: new Date(0) } })).toBeUndefined();
    expect(key('/docs/', 200, { loaderData: { page: { title: 'Overview', toJSON: () => 'constant' } } })).toBeUndefined();
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(key('/docs/', 200, { loaderData: circular })).toBeUndefined();
  });

  it('distinguishes the values that JSON.stringify confuses', () => {
    const withHole: unknown[] = [];
    withHole.length = 1;
    const value = (v: unknown) => key('/docs/', 200, { loaderData: { value: v } });
    const keys = [
      key('/docs/', 200, { loaderData: {} }),
      value(undefined),
      value('\0undefined'),
      value(null),
      value(Number.NaN),
      value(Number.POSITIVE_INFINITY),
      value(0),
      value(-0),
      value('0'),
      value([undefined]),
      value(withHole),
      value({}),
      value(Object.create(null)),
    ];
    expect(keys).not.toContain(undefined);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('ignores toJSON, which could hide the content of a value', () => {
    // React Router doesn't call toJSON: the title is serialized in the page.
    expect(key('/docs/', 200, pageWithToJSON('Overview'))).not.toBe(key('/docs/', 200, pageWithToJSON('Concepts')));
  });
});
