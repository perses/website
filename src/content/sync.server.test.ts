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

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { gunzipSync, gzipSync } from 'node:zlib';
import * as tar from 'tar';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SourceConfig } from './config.server';
import { downloadDocs } from './sync.server';

const source = { id: 'perses', repository: 'perses/perses', docsDir: 'docs' } as SourceConfig;

async function archive(root: string): Promise<ArrayBuffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of tar.c({ gzip: true, cwd: root }, ['perses-abc'])) {
    chunks.push(Buffer.from(chunk as Buffer));
  }
  const buffer = Buffer.concat(chunks);
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
}

describe('downloadDocs', () => {
  let dir: string;
  let destination: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'perses-website-sync-'));
    destination = join(dir, 'v0.55');
    mkdirSync(destination);
    writeFileSync(join(destination, 'overview.md'), 'previous version');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  });

  it('replaces the content with the docs directory of the archive', async () => {
    const repo = join(dir, 'repo');
    mkdirSync(join(repo, 'perses-abc', 'docs', 'concepts'), { recursive: true });
    writeFileSync(join(repo, 'perses-abc', 'docs', 'concepts', 'dashboard.md'), 'new version');
    writeFileSync(join(repo, 'perses-abc', 'README.md'), 'not part of the docs');
    const body = await archive(repo);
    vi.stubGlobal('fetch', async () => new Response(body));

    await downloadDocs(source, 'abc', destination);

    expect(readFileSync(join(destination, 'concepts', 'dashboard.md'), 'utf8')).toBe('new version');
    expect(existsSync(join(destination, 'overview.md'))).toBe(false);
    expect(existsSync(join(destination, 'README.md'))).toBe(false);
    expect(existsSync(`${destination}.staging`)).toBe(false);
    expect(existsSync(`${destination}.archive`)).toBe(false);
    expect(existsSync(`${destination}.previous`)).toBe(false);
  });

  it('keeps the previous content when the download fails in the middle', async () => {
    const repo = join(dir, 'repo');
    mkdirSync(join(repo, 'perses-abc', 'docs'), { recursive: true });
    writeFileSync(join(repo, 'perses-abc', 'docs', 'overview.md'), 'new version');
    const body = await archive(repo);
    let sent = false;
    const stream = new Readable({
      read() {
        if (!sent) {
          sent = true;
          this.push(Buffer.from(body.slice(0, Math.floor(body.byteLength / 2))));
        } else {
          this.destroy(new Error('connection reset'));
        }
      },
    });
    vi.stubGlobal('fetch', async () => new Response(Readable.toWeb(stream) as ReadableStream));

    await expect(downloadDocs(source, 'abc', destination)).rejects.toThrow('connection reset');

    expect(readFileSync(join(destination, 'overview.md'), 'utf8')).toBe('previous version');
    expect(existsSync(`${destination}.staging`)).toBe(false);
    expect(existsSync(`${destination}.archive`)).toBe(false);
  });

  it('keeps the previous content when the gzip trailer is truncated', async () => {
    const repo = join(dir, 'repo');
    mkdirSync(join(repo, 'perses-abc', 'docs'), { recursive: true });
    writeFileSync(join(repo, 'perses-abc', 'docs', 'overview.md'), 'new version');
    const body = await archive(repo);
    vi.stubGlobal('fetch', async () => new Response(body.slice(0, -8)));

    await expect(downloadDocs(source, 'abc', destination)).rejects.toThrow('unexpected end of file');

    expect(readFileSync(join(destination, 'overview.md'), 'utf8')).toBe('previous version');
    expect(existsSync(`${destination}.staging`)).toBe(false);
    expect(existsSync(`${destination}.archive`)).toBe(false);
  });

  it('keeps the previous content when an archive entry is corrupt', async () => {
    const repo = join(dir, 'repo');
    mkdirSync(join(repo, 'perses-abc', 'docs'), { recursive: true });
    writeFileSync(join(repo, 'perses-abc', 'docs', 'overview.md'), 'new version');
    const body = gunzipSync(Buffer.from(await archive(repo)));
    body[0] = body[0]! ^ 1;
    vi.stubGlobal('fetch', async () => new Response(gzipSync(body)));

    await expect(downloadDocs(source, 'abc', destination)).rejects.toThrow('checksum failure');

    expect(readFileSync(join(destination, 'overview.md'), 'utf8')).toBe('previous version');
    expect(existsSync(`${destination}.staging`)).toBe(false);
    expect(existsSync(`${destination}.archive`)).toBe(false);
  });

  it('keeps the previous content when the response fails after the archive data', async () => {
    const repo = join(dir, 'repo');
    mkdirSync(join(repo, 'perses-abc', 'docs'), { recursive: true });
    writeFileSync(join(repo, 'perses-abc', 'docs', 'overview.md'), 'new version');
    const body = await archive(repo);
    let sent = false;
    const stream = new Readable({
      read() {
        if (!sent) {
          sent = true;
          this.push(Buffer.from(body));
        } else {
          this.destroy(new Error('connection reset'));
        }
      },
    });
    vi.stubGlobal('fetch', async () => new Response(Readable.toWeb(stream) as ReadableStream));

    await expect(downloadDocs(source, 'abc', destination)).rejects.toThrow('connection reset');

    expect(readFileSync(join(destination, 'overview.md'), 'utf8')).toBe('previous version');
    expect(existsSync(`${destination}.staging`)).toBe(false);
    expect(existsSync(`${destination}.archive`)).toBe(false);
  });
});
