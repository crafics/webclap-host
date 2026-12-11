// A bundle's gzip undone: refused past its limit — a few megabytes can unpack to gigabytes (a gzip bomb dropped into a
// host's page would fill its memory).
import { describe, expect, it } from 'vitest';
import { gunzip } from '../src/bundle.js';

const gzip = async (bytes: Uint8Array) =>
  new Uint8Array(await new Response(new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());

describe('gunzip', () => {
  it('undoes a gzip up to its limit, and refuses one that unpacks past it', async () => {
    const zeros = await gzip(new Uint8Array(4 * 1024 * 1024));
    expect(zeros.length).toBeLessThan(64 * 1024);
    expect((await gunzip(zeros, 4 * 1024 * 1024)).length).toBe(4 * 1024 * 1024);
    await expect(gunzip(zeros, 1024 * 1024)).rejects.toThrow('the bundle unpacks to more than 1048576 bytes');
  });
});
