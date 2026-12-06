/*
 * Copyright (c) 2026 Mani Weber
 * SPDX-License-Identifier: MIT
 */

/**
 * Is a plugin healthy to play — played as a DAW plays it, offline, at its defaults and at each of its presets: it
 * sounds, every sample is a number, it stays at or under full scale, it carries no DC, it falls silent after its last
 * note (or input), and a note's end and a stolen voice do not click. Then the conformance checks (conformance.ts).
 *
 * A click is measured against the same notes played apart: the notes held (A) and the new note alone (B), each on a
 * fresh instance, against both together, where the new note steals a voice (C). What C has of sharp edges beyond A and B
 * is the steal's own — a drum's hard attack is in B as much as in C, and does not count. A note's end is measured
 * against the moment before it.
 */
import { ClapHost, type ClapEvent, type ClapPreset } from './host.js';
import { conformance } from './conformance.js';
import { memoryImportOf } from './memoryImport.js';

/** What one preset (or the defaults: `preset` null) did. */
export interface CheckedPreset {
  preset: string | null;
  /** The loudest sample, over every channel and every note played (1: full scale). */
  peak: number;
  /** The largest mean of a channel while a note is held (an effect: while it is fed). */
  dc: number;
  /** Samples that were no number (NaN, ±Infinity). */
  nonFinite: number;
  /** Seconds from the last note's end (an effect: its input's) until it stayed silent; null: not within the limit;
   *  `endless`: the plugin says its tail is endless, and was not waited for. */
  silentAfter: number | null | 'endless';
  /** How much sharper the sound is just after a note's end than just before it (1: no different). */
  endClick: number;
  /** How much sharper a stolen voice makes the sound than the same notes apart (1: no different); null: not measured
   *  (no notes, or the plugin does not say its voices). */
  stealClick: number | null;
  /** Its cost: the share of real time a block took (this machine, now). */
  cost: number;
  /** What is wrong, a sentence each; empty: healthy. */
  problems: string[];
}

export interface CheckReport {
  plugin: { id: string; name: string; version: string };
  presets: CheckedPreset[];
  /** The conformance checks that failed, with their reason; null: not run. */
  conformance: { passed: number; failed: string[] } | null;
  ok: boolean;
}

export interface CheckOptions {
  /** The key the notes are played around (default 60). */
  key?: number;
  /** Run the conformance checks too (default true). */
  conformance?: boolean;
  /** Seconds to wait for silence after the last note (default 30). */
  limit?: number;
}

const SR = 48000;
const BLOCK = 128;
/** Silent: every sample of the last 0.1 s under −80 dBFS. */
const QUIET = 1e-4;
/** A channel's mean above this (−34 dBFS) is DC. */
const DC = 0.02;
/** A note's end this many times sharper than the sound before it is a click (10 dB). Measured 06.12.2026: a gate that
 *  cuts a sine 24–68 dB, plugins with an envelope at most 1.4 dB. */
export const END_CLICK = 10;
/** A stolen voice this many times sharper than the same notes apart is a click (12 dB). Measured 06.12.2026: a gate
 *  that cuts 34–52 dB, a low bass whose one voice is stolen 19.6 dB, Wander Ring and MEMBRANA at every preset at most
 *  8.4 dB. */
export const STEAL_CLICK = 10 ** 1.2;
/** Below this sharpness (the energy of the second difference in 1 ms) nothing is a click — too faint to hear. */
const FAINT = 1e-10;

/** The sharpness of a sound in 1 ms frames: the energy of its second difference — a kink in the wave, what a click
 *  is made of; a low tone has hardly any, however loud. */
export function sharpness(channels: Float32Array[], from: number, to: number, frame = 48): number[] {
  const out: number[] = [];
  for (let s = Math.max(2, from); s + frame <= to; s += frame) {
    let e = 0;
    for (const ch of channels) for (let i = s; i < s + frame && i < ch.length; i++) {
      const d = ch[i] - 2 * ch[i - 1] + ch[i - 2];
      if (Number.isFinite(d)) e += d * d;
    }
    out.push(e / frame);
  }
  return out;
}
const most = (xs: number[]): number => xs.reduce((m, x) => Math.max(m, x), 0);

/** How much sharper the sound is in [at, at + 10 ms) than in the 10 ms before (1: no different). */
export function endClick(channels: Float32Array[], at: number): number {
  const before = most(sharpness(channels, at - 480, at));
  const after = most(sharpness(channels, at, at + 480));
  return after < FAINT ? 1 : after / Math.max(before, FAINT);
}

/** How much sharper `both` is around `at` than `held` and `alone` together (1: no different). */
export function stealClick(both: Float32Array[], held: Float32Array[], alone: Float32Array[], at: number): number {
  const [c, a, b] = [both, held, alone].map((x) => sharpness(x, at - 96, at + 960));
  let worst = 1;
  c.forEach((e, k) => {
    if (e >= FAINT) worst = Math.max(worst, e / Math.max(a[k] + b[k], FAINT));
  });
  return worst;
}

/** `seconds` of the plugin: notes on their sample, an input by sample, the transport running when asked. */
function play(host: ClapHost, samples: number, notes: { at: number; ev: ClapEvent }[], input?: (c: number, i: number) => number, transport = false): { out: Float32Array[]; ms: number } {
  const out = Array.from({ length: host.audioOut }, () => new Float32Array(samples));
  let ms = 0;
  for (let s = 0; s < samples; s += BLOCK) {
    const n = Math.min(BLOCK, samples - s);
    const events = notes.filter((e) => e.at >= s && e.at < s + n).map((e) => ({ ...e.ev, time: e.at - s }) as ClapEvent);
    const inputs = Array.from({ length: host.audioIn }, (_, c) => Float32Array.from({ length: BLOCK }, (_, i) => (input && i < n ? input(c, s + i) : 0)));
    if (transport) host.setTransport(true, 120, (s * 120) / (60 * SR));
    const t0 = performance.now();
    const o = host.process(events, inputs);
    ms += performance.now() - t0;
    o.forEach((ch, c) => out[c].set(ch.subarray(0, n), s));
  }
  return { out, ms };
}

/** Played on after `from` until the last 0.1 s stayed under QUIET: the seconds after `from`; null: not within `limit`. */
function untilSilent(host: ClapHost, limit: number, transport: boolean, start: number): number | null {
  const window = SR / 10;
  let quietSince = 0;
  for (let s = 0; s < limit * SR; s += BLOCK) {
    if (transport) host.setTransport(true, 120, ((start + s) * 120) / (60 * SR));
    const o = host.process([], Array.from({ length: host.audioIn }, () => new Float32Array(BLOCK)));
    const loud = o.some((ch) => ch.some((v) => !(Math.abs(v) < QUIET)));
    if (loud) quietSince = s + BLOCK;
    else if (s + BLOCK - quietSince >= window) return quietSince / SR;
  }
  return null;
}

function measure(out: Float32Array[], from: number, to: number): { peak: number; dc: number; nonFinite: number } {
  let peak = 0;
  let nonFinite = 0;
  let dc = 0;
  for (const ch of out) {
    let sum = 0;
    for (let i = 0; i < ch.length; i++) {
      const v = ch[i];
      if (!Number.isFinite(v)) nonFinite++;
      else {
        peak = Math.max(peak, Math.abs(v));
        if (i >= from && i < to) sum += v;
      }
    }
    dc = Math.max(dc, Math.abs(sum / Math.max(1, to - from)));
  }
  return { peak, dc, nonFinite };
}

/** Checks the plugin in `bytes` (a module; its bundle's module.wasm), at its defaults and at each of its presets. */
export async function check(bytes: Uint8Array<ArrayBuffer>, o: CheckOptions = {}): Promise<CheckReport> {
  const key = o.key ?? 60;
  const limit = o.limit ?? 30;
  const module = await WebAssembly.compile(bytes);
  const memory = memoryImportOf(bytes);
  const fresh = (preset: ClapPreset | null): ClapHost => {
    const h = ClapHost.of(module, undefined, memory);
    h.activate(SR, BLOCK);
    if (preset && !h.loadPreset(preset)) throw new Error(`the preset "${preset.name}" did not load`);
    return h;
  };
  const first = fresh(null);
  const d = first.descriptor;
  const offered = first.presets()?.presets.filter((p) => !p.pluginIds.length || p.pluginIds.some((x) => x.id === d.id)) ?? [];
  const voices = first.notes ? first.voiceInfo()?.count ?? null : null;
  const switchesOf = (h: ClapHost) => h.params.filter((p) => p.stepped && p.min === 0 && p.max === 1 && !p.hidden && !p.readonly);
  first.destroy();

  const presets: CheckedPreset[] = [];
  for (const preset of [null, ...offered]) {
    const h = fresh(preset);
    const tail = h.tail();
    const endless = tail === 0xffffffff;
    // (a plugin that takes neither notes nor sound plays by itself, on the host's clock — a step sequencer: the
    // transport runs and its switches are on, else no step is set and it is silent)
    const itself = !h.notes && h.audioIn === 0;
    if (itself) h.flush(switchesOf(h).map((p) => ({ time: 0, type: 'param', id: p.id, value: 1 }) as ClapEvent));
    const on = Math.round(0.05 * SR);
    const off = Math.round(0.55 * SR);
    const end = Math.round(0.65 * SR);
    const feed = (c: number, i: number) => (i < off ? (i % 12000 === 0 ? 0.8 : 0) + 0.1 * Math.sin((2 * Math.PI * (220 + 110 * c) * i) / SR) : 0);
    const played = play(
      h,
      end,
      h.notes ? [{ at: on, ev: { time: 0, type: 'on', key, velocity: 0.8 } }, { at: off, ev: { time: 0, type: 'off', key } }] : [],
      h.audioIn ? feed : undefined,
      itself,
    );
    const got = measure(played.out, on, off);
    let ms = played.ms;
    let blocks = Math.ceil(end / BLOCK);
    const silentAfter = endless ? 'endless' : (() => {
      const t = untilSilent(h, limit, itself, end);
      return t === null ? null : t + (end - off) / SR;
    })();
    const ends = h.notes ? endClick(played.out, off) : 1;
    h.destroy();

    // a stolen voice: the voices held, then one more (velocity 1: the loudest the plugin is asked to be)
    let steal: number | null = null;
    if (h.notes && voices && voices <= 64) {
      const at = Math.round(0.3 * SR);
      const keys = Array.from({ length: voices }, (_, i) => (key + 2 * i) % 128);
      const extra = (key + 2 * voices) % 128;
      const held = keys.map((k) => ({ at: on, ev: { time: 0, type: 'on', key: k, velocity: 1 } as ClapEvent }));
      const more = { at, ev: { time: 0, type: 'on', key: extra, velocity: 1 } as ClapEvent };
      const n = Math.round(0.5 * SR);
      const runs = [held, [more], [...held, more]].map((notes) => {
        const x = fresh(preset);
        const r = play(x, n, notes);
        x.destroy();
        return r;
      });
      for (const r of runs) {
        ms += r.ms;
        blocks += Math.ceil(n / BLOCK);
        const m = measure(r.out, 0, 0);
        got.peak = Math.max(got.peak, m.peak);
        got.nonFinite += m.nonFinite;
      }
      steal = stealClick(runs[2].out, runs[0].out, runs[1].out, at);
    }

    const name = preset?.name ?? null;
    const problems: string[] = [];
    if (got.nonFinite) problems.push(`${got.nonFinite} samples are not numbers (NaN or infinite)`);
    if (!(got.peak > 0)) problems.push(h.notes ? `it is silent: a note at key ${key} made no sound` : h.audioIn ? 'it is silent: its input made no sound' : 'it is silent: it played nothing on the running transport');
    if (got.peak > 1) problems.push(`it goes over full scale: peak ${(20 * Math.log10(got.peak)).toFixed(1)} dBFS`);
    if (got.dc > DC) problems.push(`it carries DC: a channel's mean is ${got.dc.toFixed(3)} while it plays`);
    if (silentAfter === null) problems.push(`it does not fall silent within ${limit} s after ${h.notes ? 'its last note' : itself ? 'it starts' : 'its input'} ends${tail !== null ? ` (its tail says ${(tail / SR).toFixed(2)} s)` : ''}`);
    if (ends > END_CLICK) problems.push(`a note's end clicks: ${(10 * Math.log10(ends)).toFixed(0)} dB sharper than the sound before it`);
    if (steal !== null && steal > STEAL_CLICK) problems.push(`a stolen voice clicks: ${(10 * Math.log10(steal)).toFixed(0)} dB sharper than the same notes apart`);
    presets.push({ preset: name, peak: got.peak, dc: got.dc, nonFinite: got.nonFinite, silentAfter, endClick: ends, stealClick: steal, cost: ms / blocks / ((BLOCK / SR) * 1000), problems });
  }

  let checked: CheckReport['conformance'] = null;
  if (o.conformance !== false) {
    const results = await conformance(bytes);
    checked = { passed: results.filter((r) => r.status === 'passed').length, failed: results.filter((r) => r.status === 'failed').map((r) => `${r.test}${r.details ? ` — ${r.details}` : ''}`) };
  }
  return {
    plugin: { id: d.id, name: d.name, version: d.version },
    presets,
    conformance: checked,
    ok: presets.every((p) => !p.problems.length) && !(checked?.failed.length),
  };
}
