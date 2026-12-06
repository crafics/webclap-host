// Is a plugin healthy to play (src/check.ts): the click measures on signals whose answer is known, then the whole check
// on two plugins of another toolchain (clack's gain, an effect; its polysynth, an instrument — test/plugins).
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { check, endClick, END_CLICK, stealClick, STEAL_CLICK } from '../src/check.js';

const SR = 48000;
const sine = (hz: number, n: number, gain: (i: number) => number, phase = 0) =>
  Float32Array.from({ length: n }, (_, i) => Math.sin(phase + (2 * Math.PI * hz * i) / SR) * gain(i));

describe("a note's end", () => {
  const at = 24000;
  it('cut at once clicks — a low tone as much as any', () => {
    expect(endClick([sine(65, 48000, (i) => (i < at ? 0.5 : 0), 1)], at)).toBeGreaterThan(END_CLICK);
  });
  it('cut at once clicks on a high tone too — a kink, not a steep slope (a high tone is all steep slopes)', () => {
    expect(endClick([sine(1000, 48000, (i) => (i < at ? 0.5 : 0), Math.PI / 2)], at)).toBeGreaterThan(END_CLICK);
  });
  it('in a gap of an arpeggio, the next tone starting by itself just after it, is no click — the note held on starts it too', () => {
    // (silent for the 10 ms before the note's end, a tone of its own from 1 ms after it; the release so slow it changes
    // nothing within 10 ms)
    const arp = (i: number) => (i < at - 960 ? 0.4 : i < at + 48 ? 0 : 0.4 * Math.min(1, (i - at - 48) / 96));
    const held = [sine(440, 48000, arp)];
    const letGo = [sine(440, 48000, (i) => arp(i) * (i < at ? 1 : Math.max(0, 1 - (i - at) / 48000)))];
    expect(endClick(letGo, at, held)).toBeLessThan(END_CLICK);
    // (without the note held on to compare with, it reads as one)
    expect(endClick(letGo, at)).toBeGreaterThan(END_CLICK);
  });
  it('faded out over 300 ms does not', () => {
    expect(endClick([sine(65, 48000, (i) => (i < at ? 0.5 : 0.5 * Math.max(0, 1 - (i - at) / 14400)))], at)).toBeLessThan(END_CLICK);
  });
});

describe('a stolen voice', () => {
  const at = 12000;
  const n = 24000;
  const held = [sine(65, n, () => 0.5)];
  // (the new note: a 5 ms attack)
  const alone = [sine(98, n, (i) => (i < at ? 0 : 0.5 * Math.min(1, (i - at) / 240)), 0)];
  const sum = (a: Float32Array, b: Float32Array) => a.map((v, i) => v + b[i]);
  it('that goes on under the new note is no click', () => {
    expect(stealClick([sum(held[0], alone[0])], held, alone, at)).toBeLessThan(STEAL_CLICK);
  });
  it('faded out and back in within a block of 128 clicks — a low bass as much as any', () => {
    const dip = (i: number) => (i < at || i >= at + 128 ? 1 : Math.abs(1 - (i - at) / 64));
    expect(stealClick([sum(held[0].map((v, i) => v * dip(i)), alone[0])], held, alone, at)).toBeGreaterThan(STEAL_CLICK);
  });
});

const plugin = (file: string) => path.join(import.meta.dirname, 'plugins', file);
describe.skipIf(!existsSync(plugin('clack/clack_plugin_gain.wasm')))('the whole check', () => {
  it('an effect: fed, heard, silent after its input, no notes to measure', async () => {
    const r = await check(new Uint8Array(readFileSync(plugin('clack/clack_plugin_gain.wasm'))), { limit: 2 });
    expect(r.presets.length).toBeGreaterThanOrEqual(1);
    const [p] = r.presets;
    expect([p.preset, p.nonFinite, p.stealClick, p.endClick]).toEqual([null, 0, null, 1]);
    expect(p.peak).toBeGreaterThan(0);
    expect(p.silentAfter).not.toBeNull();
    // (clack's gain fails its own state's round trip in conformance: the check says so, and is not ok)
    expect(r.conformance!.passed).toBeGreaterThan(0);
    expect(r.conformance!.failed.some((f) => f.startsWith('state-reproducibility-basic'))).toBe(true);
    expect(r.ok).toBe(false);
  }, 120_000);

  it('an instrument: a note heard and its end measured; what is wrong said, a sentence each', async () => {
    const r = await check(new Uint8Array(readFileSync(plugin('clack/clack_plugin_polysynth.wasm'))), { limit: 5, conformance: false });
    const [p] = r.presets;
    expect(p.peak).toBeGreaterThan(0);
    expect(p.nonFinite).toBe(0);
    expect(p.problems.every((s) => typeof s === 'string' && s.length > 0)).toBe(true);
    expect(r.ok).toBe(r.presets.every((x) => !x.problems.length));
  }, 120_000);
});
