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

// Reads the imports of the modules, to know which files and which packages the code of a build step depends on.
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { findPackageJSON, isBuiltin } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// A line or block comment. Each comment matches in one way only, so that a failed match doesn't backtrack in it.
const comment = String.raw`//[^\n]*\n|/\*(?:[^*]|\*(?!/))*\*/`;
// Spaces and comments between two tokens.
const gap = String.raw`(?:\s|${comment})*`;
// The names between the keyword and the from clause: punctuation, comments, and whole words except the keywords of
// another statement, so that a type-only statement without semicolon doesn't extend over the next import.
const names = String.raw`(?:[\s,*{}]|${comment}|(?!\b(?:import|export)\b)[\w$]+(?![\w$]))*?`;

// The runtime import syntaxes, with a string literal as specifier, possibly with comments between the tokens:
// - static imports and re-exports with a from clause, possibly on several lines, with or without spaces (bundles): the
//   `type` group is set for the type-only statements,
// - side-effect imports (the keyword followed by the string only),
// - dynamic imports, possibly with options after the specifier,
// - calls of the `__require` helper of the bundles (CommonJS interop), not the plain calls of require, which are
//   mostly found in the comments of the bundled packages.
const importPattern = new RegExp(
  [
    String.raw`\b(?:import|export)${gap}(?<type>type\s+(?!from\b))?${names}` +
      String.raw`\bfrom${gap}(?<q1>['"])(?<from>[^'"\n]+)\k<q1>`,
    String.raw`\bimport${gap}(?<q2>['"])(?<bare>[^'"\n]+)\k<q2>`,
    String.raw`\bimport${gap}\(${gap}(?<q3>['"])(?<dynamic>[^'"\n]+)\k<q3>${gap}[,)]`,
    String.raw`\b__require\s*\(\s*(?<q4>['"])(?<required>[^'"\n]+)\k<q4>\s*\)`,
  ].join('|'),
  'g'
);

/**
 * Lists the runtime import specifiers of the code (relative and bare), unique, in order of appearance. It excludes the
 * type-only imports and exports and the Node.js builtins (`node:fs`, `path`), and includes the calls of the `__require`
 * helper of the bundles with a string literal. The code is not tokenized: an import written in a comment or in a
 * string is listed too.
 */
export function parseImports(code: string): string[] {
  const specifiers = new Set<string>();
  for (const match of code.matchAll(importPattern)) {
    const { type, from, bare, dynamic, required } = match.groups ?? {};
    if (type) continue;
    const specifier = from ?? bare ?? dynamic ?? required;
    if (specifier && !isBuiltin(specifier)) specifiers.add(specifier);
  }
  return [...specifiers];
}

export interface ModuleGraph {
  /** Absolute paths of the modules reached from the entry by their relative imports, entry included, sorted. */
  files: string[];
  /** Bare specifiers imported by these modules, sorted, unique. */
  packages: string[];
  /** Relative imports matching no file, as `<absolute path of the importer>: <specifier>`. */
  unresolved: string[];
}

function isFile(path: string): boolean {
  return existsSync(path) && statSync(path).isFile();
}

function resolveRelative(importer: string, specifier: string): string | undefined {
  const base = resolve(dirname(importer), specifier);
  return [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`].find(isFile);
}

/** Follows the relative imports from the entry (absolute path) and lists the files and the packages they use. */
export function collectModuleGraph(entry: string): ModuleGraph {
  if (!isFile(entry)) return { files: [], packages: [], unresolved: [entry] };

  const files = new Set<string>();
  const packages = new Set<string>();
  const unresolved: string[] = [];

  const visit = (file: string): void => {
    if (files.has(file)) return;
    files.add(file);
    for (const specifier of parseImports(readFileSync(file, 'utf8'))) {
      if (!specifier.startsWith('.')) {
        packages.add(specifier);
        continue;
      }
      const target = resolveRelative(file, specifier);
      if (target) visit(target);
      else unresolved.push(`${file}: ${specifier}`);
    }
  };
  visit(entry);

  return { files: [...files].toSorted(), packages: [...packages].toSorted(), unresolved };
}

export interface InstalledPackages {
  /** `name@version` of the packages and of their dependencies, sorted, unique. */
  packages: string[];
  /**
   * How the specifiers and the dependencies resolve, as `<specifier or package> > <package>`, sorted, unique. A package
   * is `name@version`, followed in parentheses by the packages its peers resolve to when it has some: two versions of a
   * package can be installed together, and so can two instances of a version installed with other peers. The list of
   * the packages alone doesn't change when an importer switches from one of them to the other.
   */
  resolutions: string[];
  /** Specifiers that can't be resolved from the importer. */
  unresolved: string[];
}

interface Manifest {
  name?: string;
  version?: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

// The packages of type declarations (`@types/react`) contain no code: an upgrade can't change the output of the build.
// They are installed as regular dependencies and as peers of packages with code, and are neither listed nor followed.
const isTypeDeclarations = (name: string): boolean => name.startsWith('@types/');

/** Names of the peers that must be installed for the package to run (the optional peers are left out). */
function peerNames(manifest: Manifest): string[] {
  // An installed optional peer is not followed either: pnpm links typescript and the type declarations as optional
  // peers of packages with code. The optional peers loaded at runtime today (react-dom, @emotion/react...) are covered
  // anyway: imported directly by the code, or bundled in the server build.
  return Object.keys(manifest.peerDependencies ?? {}).filter(
    (name) => !manifest.peerDependenciesMeta?.[name]?.optional && !isTypeDeclarations(name)
  );
}

/** Names of the dependencies that must be installed for the package to run. */
function dependencyNames(manifest: Manifest): string[] {
  return [
    ...Object.keys(manifest.dependencies ?? {}).filter((name) => !isTypeDeclarations(name)),
    ...Object.keys(manifest.optionalDependencies ?? {}).filter((name) => !isTypeDeclarations(name)),
    ...peerNames(manifest),
  ];
}

/** Looks for `node_modules/<name>/package.json` from the directory, then from its parents, like Node.js does. */
function findDependency(name: string, from: string): string | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name, 'package.json');
    if (isFile(candidate)) return realpathSync(candidate);
    if (dirname(dir) === dir) return undefined;
  }
}

/**
 * Resolves the bare specifiers from the importer (absolute path of a file) and follows the dependencies of the packages
 * in node_modules. The lookup starts from the real directory of each package: pnpm installs the dependencies of a
 * package next to it in its store, not next to the symlink in node_modules. The dependencies that are not installed are
 * skipped, their code can't run. The packages of type declarations are left out.
 */
export function installedPackages(specifiers: string[], importer: string): InstalledPackages {
  const packages = new Set<string>();
  const resolutions = new Set<string>();
  const unresolved: string[] = [];
  const manifests = new Map<string, Manifest>();
  const labels = new Map<string, string>();
  const visited = new Set<string>();

  const manifestAt = (manifestPath: string): Manifest => {
    let manifest = manifests.get(manifestPath);
    if (manifest === undefined) {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Manifest;
      manifests.set(manifestPath, manifest);
    }
    return manifest;
  };

  // The label of a package instance: `name@version`, with the labels of its peers. A package without name or version
  // is labeled by its location, so it is never confused with another one.
  const labelOf = (manifestPath: string, labeling = new Set<string>()): string => {
    const known = labels.get(manifestPath);
    if (known !== undefined) return known;
    const manifest = manifestAt(manifestPath);
    const base = manifest.name && manifest.version ? `${manifest.name}@${manifest.version}` : manifestPath;
    if (labeling.has(manifestPath)) return base;
    labeling.add(manifestPath);
    const peers = peerNames(manifest)
      .map((name) => findDependency(name, dirname(manifestPath)))
      .filter((peer): peer is string => peer !== undefined)
      .map((peer) => labelOf(peer, labeling))
      .toSorted();
    labeling.delete(manifestPath);
    const label = peers.length > 0 ? `${base}(${peers.join(',')})` : base;
    labels.set(manifestPath, label);
    return label;
  };

  const visit = (manifestPath: string): void => {
    if (visited.has(manifestPath)) return;
    visited.add(manifestPath);
    const manifest = manifestAt(manifestPath);
    if (manifest.name && manifest.version) packages.add(`${manifest.name}@${manifest.version}`);
    for (const name of dependencyNames(manifest)) {
      const dependency = findDependency(name, dirname(manifestPath));
      if (dependency) {
        resolutions.add(`${labelOf(manifestPath)} > ${labelOf(dependency)}`);
        visit(dependency);
      }
    }
  };

  for (const specifier of specifiers.filter((s) => !isTypeDeclarations(s))) {
    let manifestPath: string | undefined;
    try {
      manifestPath = findPackageJSON(specifier, pathToFileURL(importer));
    } catch {
      manifestPath = undefined;
    }
    if (manifestPath) {
      const real = realpathSync(manifestPath);
      resolutions.add(`${specifier} > ${labelOf(real)}`);
      visit(real);
    } else unresolved.push(specifier);
  }

  return { packages: [...packages].toSorted(), resolutions: [...resolutions].toSorted(), unresolved };
}
