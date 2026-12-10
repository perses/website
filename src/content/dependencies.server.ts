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
import { existsSync, readFileSync, statSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, resolve } from 'node:path';

// - `import … from '…'` and `export … from '…'`, possibly on several lines, with or without spaces (bundles): `type`
//   is set for the type-only statements,
// - `import '…'`,
// - `import('…')` with a string literal.
const importPattern = new RegExp(
  [
    String.raw`\b(?:import|export)\s*(?<type>type\s+(?!from\b))?[\w$\s,*{}]*?\bfrom\s*(?<q1>['"])(?<from>[^'"\n]+)\k<q1>`,
    String.raw`\bimport\s*(?<q2>['"])(?<bare>[^'"\n]+)\k<q2>`,
    String.raw`\bimport\s*\(\s*(?<q3>['"])(?<dynamic>[^'"\n]+)\k<q3>\s*\)`,
  ].join('|'),
  'g'
);

/**
 * Lists the runtime import specifiers of the code (relative and bare), unique, in order of appearance. It excludes the
 * type-only imports and exports and the Node.js builtins (`node:fs`, `path`). The code is not tokenized: an import
 * written in a comment or in a string is listed too.
 */
export function parseImports(code: string): string[] {
  const specifiers = new Set<string>();
  for (const match of code.matchAll(importPattern)) {
    const { type, from, bare, dynamic } = match.groups ?? {};
    if (type) continue;
    const specifier = from ?? bare ?? dynamic;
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
