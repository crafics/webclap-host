/*
 * Copyright (c) 2026 Mani Weber
 * SPDX-License-Identifier: MIT
 */

/**
 * A WCLAP bundle as the WebCLAP README hands it over: a `.tar.gz` "which expands into the bundle directory", its binary
 * at `module.wasm`. Which of the two forms a WCLAP is (a self-contained `.wasm`, or a bundle) its caller says - by the
 * file's extension or the Content-Type, as the README asks ("distinguished using the magic number ... that's not
 * recommended"): ClapHost.load for a module, ClapHost.loadBundle for a bundle. The archive is
 * plain ustar (prefix and name), gzip undone by the platform's DecompressionStream (a browser's, Node's) — no
 * dependencies. A bundle whose files lie in one folder (as some packers put one around them) is taken too.
 */
import { utf8Decode } from './utf8.js';

/** A bundle's files, by their path inside it. */
export type BundleFiles = Map<string, Uint8Array>;

const BLOCK = 512;

/** The files of a tar, by their path — a single top folder taken off when every file lies in it. */
export function untar(bytes: Uint8Array): BundleFiles {
  const raw = new Map<string, Uint8Array>();
  const str = (at: number, len: number) => utf8Decode(bytes.subarray(at, at + len)).replace(/\0.*$/s, '');
  for (let at = 0; at + BLOCK <= bytes.length; ) {
    if (bytes.subarray(at, at + BLOCK).every((b) => b === 0)) break;
    const prefix = str(at + 345, 155);
    const path = (prefix ? `${prefix}/` : '') + str(at, 100);
    const size = parseInt(str(at + 124, 12).trim() || '0', 8);
    const type = bytes[at + 156];
    at += BLOCK;
    if (type === 0x30 || type === 0) raw.set(path, new Uint8Array(bytes.subarray(at, at + size)));
    at += Math.ceil(size / BLOCK) * BLOCK;
  }
  const tops = new Set([...raw.keys()].map((p) => p.split('/')[0]));
  if (tops.size !== 1 || [...raw.keys()].some((p) => !p.includes('/'))) return raw;
  const [top] = tops;
  return new Map([...raw].map(([p, b]) => [p.slice(top.length + 1), b]));
}

/** The most a bundle unpacks to (as FaustWave's player takes a build's file): a gzip that would grow past it — a few
 *  megabytes can unpack to gigabytes — is refused before it fills the memory. */
export const MAX_BUNDLE_BYTES = 100 * 1024 * 1024;

/** gzip undone (DecompressionStream: in browsers, workers and Node) — refused past `max` bytes. */
export async function gunzip(bytes: Uint8Array, max = MAX_BUNDLE_BYTES): Promise<Uint8Array> {
  const reader = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let r = await reader.read(); !r.done; r = await reader.read()) {
    size += r.value.length;
    if (size > max) {
      await reader.cancel();
      throw new Error(`the bundle unpacks to more than ${max} bytes`);
    }
    chunks.push(r.value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/** A bundle's `.tar.gz` read: its module's bytes and its files. */
export async function bundleOf(tarGz: Uint8Array): Promise<{ module: Uint8Array<ArrayBuffer>; files: BundleFiles }> {
  const files = untar(await gunzip(tarGz));
  const module = files.get('module.wasm');
  if (!module) throw new Error(`the bundle has no module.wasm at its top (it has ${[...files.keys()].slice(0, 8).join(', ')})`);
  return { module: module as Uint8Array<ArrayBuffer>, files };
}
