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

import { execFile } from 'node:child_process';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { promisify } from 'node:util';
import { createGunzip } from 'node:zlib';
import * as tar from 'tar';
import { loadConfig, rootDir, type SourceConfig } from './config.server.ts';
import {
  type Manifest,
  type ManifestSource,
  type ManifestVersion,
  manifestPath,
  readManifest,
  sourcesCacheDir,
} from './manifest.server.ts';
import { parseLsRemote, resolveVersions } from './versions.server.ts';

const execFileAsync = promisify(execFile);

async function lsRemote(repository: string, flags: string[], patterns: string[] = []): Promise<string> {
  const args = ['ls-remote', ...flags, `https://github.com/${repository}.git`, ...patterns];
  const { stdout } = await execFileAsync('git', args, {
    maxBuffer: 32 * 1024 * 1024,
  });
  return stdout;
}

/**
 * downloadDocs downloads the archive of the repository at the given commit and extracts the docs directory only.
 * The archive is extracted in a staging directory, which replaces the destination only once the extraction succeeded:
 * when the download fails, the previous content of the destination, referenced by the previous manifest, is kept.
 */
export async function downloadDocs(source: SourceConfig, sha: string, destination: string): Promise<void> {
  const response = await fetch(`https://codeload.github.com/${source.repository}/tar.gz/${sha}`);
  if (!response.ok || response.body === null) {
    throw new Error(`unable to download ${source.repository}@${sha}: ${response.status} ${response.statusText}`);
  }
  const docsDir = source.docsDir.replace(/^\/+|\/+$/g, '');
  const depth = docsDir.split('/').length;
  const staging = `${destination}.staging`;
  const archive = `${destination}.archive`;
  const previous = `${destination}.previous`;
  await rm(staging, { recursive: true, force: true });
  await mkdir(staging, { recursive: true });
  try {
    await rm(archive, { force: true });
    await pipeline(
      Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>),
      createWriteStream(archive, { flags: 'wx' }),
    );
    await tar.x({
      file: archive,
      cwd: staging,
      strip: 1 + depth,
      strict: true,
      // The first segment of each entry is the archive root folder `<repo>-<sha>`.
      filter: (path) => path.split('/').slice(1, 1 + depth).join('/') === docsDir && path.split('/').length > 1 + depth,
    });
    // Tar can stop at the end marker before validating the gzip trailer.
    await pipeline(
      createReadStream(archive),
      createGunzip(),
      new Writable({ write(_chunk, _encoding, callback) { callback(); } }),
    );
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  } finally {
    await rm(archive, { force: true });
  }
  await rm(previous, { recursive: true, force: true });
  if (existsSync(destination)) {
    await rename(destination, previous);
  }
  await rename(staging, destination);
  await rm(previous, { recursive: true, force: true });
}

async function resolveSource(source: SourceConfig): Promise<Omit<ManifestVersion, 'dir'>[]> {
  if (source.versioning) {
    const output = await lsRemote(
      source.repository,
      source.versioning.releaseBranch === undefined ? ['--tags'] : ['--tags', '--heads'],
    );
    return resolveVersions(parseLsRemote(output), source.versioning);
  }
  const branch = source.branch ?? 'main';
  const [ref] = parseLsRemote(await lsRemote(source.repository, [], [`refs/heads/${branch}`]));
  if (ref === undefined) {
    throw new Error(`branch "${branch}" not found in ${source.repository}`);
  }
  return [{ id: branch, ref: branch, sha: ref.sha, release: '' }];
}

export interface SyncOptions {
  /** Re-download every version even if the commit didn't change. */
  force?: boolean;
  log?: (message: string) => void;
}

/**
 * syncSources resolves the versions of every documentation source and downloads the ones that changed since the
 * last synchronization. When the network is not available, the previous synchronization is kept.
 */
export async function syncSources({ force = false, log = console.log }: SyncOptions = {}): Promise<Manifest> {
  const config = loadConfig();
  const previous = readManifest();
  const sources: Record<string, ManifestSource> = {};

  await Promise.all(
    config.docs.sources.map(async (source) => {
      let resolved: Omit<ManifestVersion, 'dir'>[];
      try {
        resolved = await resolveSource(source);
      } catch (error) {
        const fallback = previous?.sources[source.id];
        if (fallback === undefined) {
          throw error;
        }
        log(`⚠ ${source.id}: unable to resolve versions, keeping the previous synchronization (${String(error)})`);
        sources[source.id] = fallback;
        return;
      }
      if (resolved.length === 0) {
        log(`⚠ ${source.id}: no version to publish, the source is not displayed`);
      }
      const versions = await Promise.all(
        resolved.map(async (version) => {
          const destination = join(sourcesCacheDir(), source.id, version.id);
          const dir = relative(rootDir(), destination);
          const label = `${source.id} ${version.id}${version.preview ? ' (preview)' : ''}`;
          const before = previous?.sources[source.id]?.versions.find((v) => v.id === version.id);
          if (!force && before?.sha === version.sha && existsSync(destination)) {
            log(`✓ ${label} up to date (${version.ref})`);
            return { ...version, dir };
          }
          log(`↓ ${label} from ${version.ref} (${version.sha.slice(0, 7)})`);
          await downloadDocs(source, version.sha, destination);
          return { ...version, dir };
        }),
      );
      sources[source.id] = { id: source.id, versioned: source.versioning !== undefined, versions };
    }),
  );

  const manifest: Manifest = { generatedAt: new Date().toISOString(), sources };
  await mkdir(sourcesCacheDir(), { recursive: true });
  await writeFile(manifestPath(), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}
