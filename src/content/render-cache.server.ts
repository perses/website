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

// The render cache keeps the result of the most expensive steps of the build from one build to the next, in
// `.cache/render/`:
// - `markdown/`: the rendered markdown of the documentation pages, keyed by the content of the page, everything used to
//   resolve its links, the modules imported by the documentation module, the installed versions of the packages they
//   import, `website.yaml` and `vite.config.ts`,
// - `pages/`: the prerendered HTML pages, keyed by the server build (with the installed versions of the packages it
//   imports), the URL and the data of the loaders.
// Both keys include the patches of the dependencies (`pnpm patch`), which change their code but not their version.
// An entry is a pure function of its key, so it is reused as is: only the pages whose content, data or code changed are
// rendered again. At the end of the build, the entries that were not used are removed.
import { createHash, type Hash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { parseAllDocuments } from 'yaml';
import { cacheDir, rootDir } from './config.server.ts';
import { collectModuleGraph, installedPackages, parseImports } from './dependencies.server.ts';

export type RenderCacheKind = 'markdown' | 'pages';

// Change it when the format of the entries changes, so the entries of the previous builds are ignored.
const formatVersion = '1';

const extensions: Record<RenderCacheKind, string> = { markdown: '.json', pages: '.html' };

export function renderCacheDir(): string {
  return join(cacheDir(), 'render');
}

function entryPath(kind: RenderCacheKind, key: string): string {
  return join(renderCacheDir(), kind, `${key}${extensions[kind]}`);
}

/**
 * renderCacheEnabled is true in the production build only: the dev server renders the content on every request.
 */
export function renderCacheEnabled(): boolean {
  return process.env.NODE_ENV === 'production';
}

export interface RenderCacheStats {
  reused: Record<RenderCacheKind, number>;
  rendered: Record<RenderCacheKind, number>;
}

const statsKey: unique symbol = Symbol.for('perses-website.render-cache-stats');

/**
 * renderCacheStats returns the number of entries reused and rendered by the current build. The server build
 * (prerendering) and the React Router config (end of the build) each load their own instance of this module, in the
 * same process: the statistics are stored in the global object.
 */
export function renderCacheStats(): RenderCacheStats {
  const store = globalThis as typeof globalThis & { [statsKey]?: RenderCacheStats };
  store[statsKey] ??= { reused: { markdown: 0, pages: 0 }, rendered: { markdown: 0, pages: 0 } };
  return store[statsKey];
}

let warned = false;

function warnCacheError(error: unknown) {
  if (!warned) {
    warned = true;
    console.warn(`⚠ unable to use the render cache (${String(error)})`);
  }
}

/**
 * readCacheEntry returns the content of an entry, or undefined when it doesn't exist.
 */
export function readCacheEntry(kind: RenderCacheKind, key: string): string | undefined {
  const path = entryPath(kind, key);
  let contents: string;
  try {
    contents = readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
  try {
    // The modification time marks the entries used by the current build, see pruneRenderCache.
    const now = new Date();
    utimesSync(path, now, now);
  } catch (error) {
    warnCacheError(error);
  }
  renderCacheStats().reused[kind]++;
  return contents;
}

/**
 * writeCacheEntry stores an entry. A failure is reported but doesn't fail the build: the cache is only an optimization.
 */
export function writeCacheEntry(kind: RenderCacheKind, key: string, contents: string): void {
  const path = entryPath(kind, key);
  // The entry is written in a temporary file then renamed, so an interrupted build never leaves a truncated entry.
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(temporary, contents);
    renameSync(temporary, path);
    renderCacheStats().rendered[kind]++;
  } catch (error) {
    try {
      rmSync(temporary, { force: true });
    } catch {
      // The original error is reported below.
    }
    warnCacheError(error);
  }
}

/**
 * pruneRenderCache removes the entries that were not used since the given time, by default the start of the process:
 * at the end of a build, only the entries used by this build are kept. It returns the number of removed entries.
 * A failure is reported but doesn't fail the build.
 */
export function pruneRenderCache(since = performance.timeOrigin): number {
  let removed = 0;
  for (const kind of Object.keys(extensions) as RenderCacheKind[]) {
    const dir = join(renderCacheDir(), kind);
    let files: string[];
    try {
      files = readdirSync(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        warnCacheError(error);
      }
      continue;
    }
    for (const file of files) {
      const path = join(dir, file);
      try {
        // Margin for the file systems storing the modification time with a precision of one or two seconds.
        if (statSync(path).mtimeMs < since - 2000) {
          rmSync(path, { force: true });
          removed++;
        }
      } catch (error) {
        warnCacheError(error);
      }
    }
  }
  return removed;
}

export function hashOf(...parts: string[]): string {
  const hash = createHash('sha256');
  for (const part of parts) {
    hash.update(part);
    hash.update('\0');
  }
  return hash.digest('hex');
}

const ignoredFile = /\.test\.[jt]sx?$/;

/** FileContents returns the content of a file to hash, possibly normalized. */
type FileContents = (path: string, contents: Buffer) => Buffer | string;

const rawContents: FileContents = (_path, contents) => contents;

function hashPath(hash: Hash, path: string, contentsOf: FileContents) {
  let entries;
  try {
    entries = readdirSync(path, { withFileTypes: true });
  } catch {
    hash.update(`${relative(rootDir(), path)}\0`);
    try {
      hash.update(contentsOf(path, readFileSync(path)));
    } catch {
      // A missing file is part of the fingerprint too.
    }
    hash.update('\0');
    return;
  }
  for (const entry of entries.toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (entry.isDirectory() || (entry.isFile() && !ignoredFile.test(entry.name))) {
      hashPath(hash, join(path, entry.name), contentsOf);
    }
  }
}

// The major version of Node.js: a patch release doesn't change the output.
const nodeMajorVersion = () => process.versions.node.split('.')[0];

/** How the packages used by a build step resolve (see `InstalledPackages.resolutions`), and the patches. */
interface Dependencies {
  resolutions: string[];
  patches: string;
}

function computeFingerprint(paths: string[], contentsOf: FileContents, dependencies?: Dependencies): string {
  const hash = createHash('sha256');
  hash.update(`${formatVersion}\0${nodeMajorVersion()}\0`);
  for (const path of paths) {
    hashPath(hash, resolve(rootDir(), path), contentsOf);
  }
  hash.update(`${dependencies?.resolutions.join('\n') ?? ''}\0${dependencies?.patches ?? ''}\0`);
  return hash.digest('hex');
}

const patchesByLockfile = new Map<string, string>();

/**
 * patchedDependencies returns the `patchedDependencies` section of `pnpm-lock.yaml`, serialized, or an empty string
 * when there is none or no lockfile: a patch changes the code of a package but not its version. pnpm writes several
 * YAML documents in the lockfile, the section is looked for in each of them. It throws when the lockfile is invalid. It
 * is computed once per process.
 */
function patchedDependencies(): string {
  const lockfile = join(rootDir(), 'pnpm-lock.yaml');
  let result = patchesByLockfile.get(lockfile);
  if (result === undefined) {
    let contents = '';
    try {
      contents = readFileSync(lockfile, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
    const sections: unknown[] = [];
    for (const document of parseAllDocuments(contents)) {
      const [error] = document.errors;
      if (error) {
        throw new Error(`invalid ${lockfile}: ${error.message}`);
      }
      const section = document.get('patchedDependencies');
      if (section !== undefined) {
        sections.push(section);
      }
    }
    result = sections.length > 0 ? JSON.stringify(sections) : '';
    patchesByLockfile.set(lockfile, result);
  }
  return result;
}

const warnedMessages = new Set<string>();

function warnOnce(message: string) {
  if (!warnedMessages.has(message)) {
    warnedMessages.add(message);
    console.warn(message);
  }
}

// The reasons of a fallback to broader inputs: specifiers that can't be resolved, or an error while listing the
// dependencies (unreadable package.json, invalid lockfile...).
const unresolvedReason = (unresolved: string[]): string | undefined =>
  unresolved.length > 0 ? `unable to resolve ${unresolved.join(', ')}` : undefined;

const listingErrorReason = (error: unknown): string =>
  `unable to list the dependencies (${error instanceof Error ? error.message : String(error)})`;

const codeFingerprints = new Map<string, string>();

/**
 * codeFingerprint hashes the modules reached from the entry by their relative imports, the extra paths (files or
 * directories), both relative to the root of the website, the installed versions of the packages these modules import
 * with their dependencies, the patches of the dependencies and the major version of Node.js. It is computed once per
 * process. When an import can't be resolved or the dependencies can't be listed, it hashes `src` and `pnpm-lock.yaml`
 * instead of the modules and the packages, with a warning.
 */
export function codeFingerprint(entry: string, extraPaths: string[]): string {
  const entryFile = resolve(rootDir(), entry);
  const extra = extraPaths.map((path) => resolve(rootDir(), path));
  const id = [entryFile, ...extra].join('\0');
  let result = codeFingerprints.get(id);
  if (result === undefined) {
    let files: string[] = [];
    let dependencies: Dependencies | undefined;
    let fallbackReason: string | undefined;
    try {
      const graph = collectModuleGraph(entryFile);
      const installed = installedPackages(graph.packages, entryFile);
      files = graph.files;
      dependencies = { resolutions: installed.resolutions, patches: patchedDependencies() };
      fallbackReason = unresolvedReason([...graph.unresolved, ...installed.unresolved]);
    } catch (error) {
      fallbackReason = listingErrorReason(error);
    }
    if (fallbackReason === undefined) {
      result = computeFingerprint([...files, ...extra], rawContents, dependencies);
    } else {
      warnOnce(
        `⚠ render cache: ${fallbackReason}, src and pnpm-lock.yaml are hashed instead: the markdown will be ` +
          'rendered again after any change',
      );
      result = computeFingerprint(['src', ...extra, 'pnpm-lock.yaml'], rawContents);
    }
    codeFingerprints.set(id, result);
  }
  return result;
}

const scriptFile = /\.[cm]?js$/;

function scriptFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? scriptFiles(join(dir, entry.name)) : scriptFile.test(entry.name) ? [join(dir, entry.name)] : [],
  );
}

/** packagesImportedBy lists how the packages imported by the scripts of a directory resolve, dependencies included. */
function packagesImportedBy(dir: string): { resolutions: string[]; unresolved: string[] } {
  const resolutions = new Set<string>();
  const unresolved = new Set<string>();
  for (const file of scriptFiles(dir)) {
    // The relative imports point at the files of the directory, already hashed.
    const specifiers = parseImports(readFileSync(file, 'utf8')).filter((s) => !s.startsWith('.') && !s.startsWith('/'));
    const installed = installedPackages(specifiers, file);
    installed.resolutions.forEach((resolution) => resolutions.add(resolution));
    installed.unresolved.forEach((name) => unresolved.add(name));
  }
  return { resolutions: [...resolutions].toSorted(), unresolved: [...unresolved].toSorted() };
}

// React Router writes the list of the prerendered paths in the server build. It is only used to check that the
// requested path is prerendered, which is always the case of the page being prerendered: it is left out of the
// fingerprint of the server build, so that adding a page (a blog post, a page of the documentation) doesn't render all
// the other pages again. Only an array of string literals matches: if the format changes, the list is hashed again.
const prerenderPathsDeclaration = /^var prerender = \[(?:\s*"(?:[^"\\\r\n]|\\.)*",?)*\s*\];$/m;

const serverBuildFingerprints = new Map<string, string>();

/**
 * serverBuildFingerprint hashes the server build, without the list of the prerendered paths, together with the
 * installed versions of the packages its scripts import (with their dependencies), the patches of the dependencies and
 * the major version of Node.js. It is computed once per process. When a package can't be resolved or the dependencies
 * can't be listed, it hashes `pnpm-lock.yaml` instead of the packages, with a warning.
 */
export function serverBuildFingerprint(serverBuildDir: string): string {
  let result = serverBuildFingerprints.get(serverBuildDir);
  if (result === undefined) {
    let found = false;
    let dependencies: Dependencies | undefined;
    let fallbackReason: string | undefined;
    try {
      const imported = packagesImportedBy(resolve(rootDir(), serverBuildDir));
      dependencies = { resolutions: imported.resolutions, patches: patchedDependencies() };
      fallbackReason = unresolvedReason(imported.unresolved);
    } catch (error) {
      fallbackReason = listingErrorReason(error);
    }
    const resolved = fallbackReason === undefined;
    if (!resolved) {
      warnOnce(
        `⚠ render cache: ${fallbackReason}, pnpm-lock.yaml is hashed instead: a change of any dependency will ` +
          'render all the pages again',
      );
    }
    result = computeFingerprint(resolved ? [serverBuildDir] : [serverBuildDir, 'pnpm-lock.yaml'], (path, contents) => {
      if (!scriptFile.test(path)) {
        return contents;
      }
      return contents.toString('utf8').replace(prerenderPathsDeclaration, () => {
        found = true;
        return 'var prerender = [];';
      });
    }, dependencies);
    if (!found) {
      console.warn(
        '⚠ render cache: the list of the prerendered paths was not found in the server build, adding a page will ' +
          'render all the pages again',
      );
    }
    serverBuildFingerprints.set(serverBuildDir, result);
  }
  return result;
}

/**
 * serializeLoaderData serializes the data of the loaders for the key of a page. Its encoding is exact for the values
 * that React Router serializes as is in the page (turbo-stream): the plain objects (their own enumerable string keys),
 * the arrays (with their holes), the strings, the numbers (with -0, NaN and the infinities), the booleans, null and
 * undefined. Unlike JSON.stringify, it never calls toJSON, which could hide the content of a value, and it keeps the
 * difference between undefined, a missing property and a hole. It throws for the other values (class instances such as
 * Date, functions, circular references).
 */
function serializeLoaderData(value: unknown, parts: string[], ancestors: Set<object>): void {
  switch (typeof value) {
    case 'undefined':
      parts.push('u');
      return;
    case 'boolean':
      parts.push(value ? 't' : 'f');
      return;
    case 'number':
      // String(-0) is '0'.
      parts.push(Object.is(value, -0) ? 'n-0' : `n${value}`);
      return;
    case 'string':
      parts.push(JSON.stringify(value));
      return;
    case 'object':
      break;
    default:
      throw new TypeError(`unsupported value of type ${typeof value}`);
  }
  if (value === null) {
    parts.push('z');
    return;
  }
  if (ancestors.has(value)) {
    throw new TypeError('unsupported circular reference');
  }
  ancestors.add(value);
  const prototype: unknown = Object.getPrototypeOf(value);
  if (Array.isArray(value)) {
    if (prototype !== Array.prototype) {
      throw new TypeError('unsupported array subclass');
    }
    parts.push('[');
    for (let i = 0; i < value.length; i++) {
      if (i > 0) {
        parts.push(',');
      }
      if (i in value) {
        serializeLoaderData(value[i], parts, ancestors);
      } else {
        parts.push('h');
      }
    }
    parts.push(']');
  } else if (prototype === Object.prototype || prototype === null) {
    // The objects without prototype are serialized differently by React Router.
    parts.push(prototype === null ? 'N{' : '{');
    Object.keys(value).forEach((key, index) => {
      parts.push(index > 0 ? ',' : '', JSON.stringify(key), ':');
      serializeLoaderData((value as Record<string, unknown>)[key], parts, ancestors);
    });
    parts.push('}');
  } else {
    throw new TypeError('unsupported object, only the plain objects and the arrays are supported');
  }
  ancestors.delete(value);
}

/**
 * pageCacheKey identifies a prerendered page: the server build (all the code of the website, and the names of the
 * client assets), the dependencies, the path, the status and the data of the loaders. It returns undefined when the
 * data can't be serialized exactly (class instances, promises...): the page is then always rendered.
 */
export function pageCacheKey(serverBuildDir: string, path: string, status: number, data: unknown): string | undefined {
  const parts: string[] = [];
  try {
    serializeLoaderData(data, parts, new Set());
  } catch {
    return undefined;
  }
  return hashOf(serverBuildFingerprint(serverBuildDir), path, String(status), parts.join(''));
}
