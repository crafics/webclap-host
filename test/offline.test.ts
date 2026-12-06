// renderOffline: a plugin played block after block, its events on their frames — on a plugin of another toolchain
// (clack polysynth, test/plugins).
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ClapHost } from '../src/host.js';
import { renderOffline } from '../src/offline.js';

const SYNTH = path.join(import.meta.dirname, 'plugins/clack/clack_plugin_polysynth.wasm');
const load = () => ClapHost.load(new Uint8Array(readFileSync(SYNTH)));
const notes = [
  { time: 1000, type: 'on' as const, key: 60, velocity: 1 },
  { time: 3000, type: 'off' as const, key: 60 },
];

describe.skipIf(!existsSync(SYNTH))('renderOffline', () => {
  it('silence before the note, sound from its frame on', async () => {
    const [out] = renderOffline(await load(), { sampleRate: 48000, frames: 4000, events: notes });
    expect(out.length).toBe(4000);
    expect(out.subarray(0, 1000).every((v) => v === 0)).toBe(true);
    expect(out.subarray(1000, 1100).some((v) => v !== 0)).toBe(true);
  });

  it('the same sound whatever the blocks: each event on its own frame', async () => {
    const big = renderOffline(await load(), { sampleRate: 48000, frames: 4000, events: notes, block: 512 });
    const small = renderOffline(await load(), { sampleRate: 48000, frames: 4000, events: notes, block: 37 });
    expect(small[0]).toEqual(big[0]);
  });

  it('an event outside the render is an error, not dropped', async () => {
    const h = await load();
    expect(() => renderOffline(h, { sampleRate: 48000, frames: 100, events: [{ time: 100, type: 'on', key: 60 }] })).toThrow('an event at frame 100, outside the render');
  });
});
