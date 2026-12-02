// Copyright (c) 2026 Mani Weber
// SPDX-License-Identifier: MIT

/**
 * CLAP conformance for a WebCLAP module, on the host of this package — the tests of clap-validator (free-audio, MIT;
 * github.com/free-audio/clap-validator @ 5bc2ef3727, src/tests and src/plugin/process.rs), carried over: the same names,
 * the same steps, numbers and failure texts, as a WebAssembly host plays them — on any system, no native host and no
 * bridge between. Where the validator's helpers were not read (its audio buffers, its transport's mapping), the CLAP
 * headers decide, and the test says so. Two tests of our own (fw-*) ask what the validator does not: two plugins of one
 * module, and a plugin's memory after it is destroyed.
 *
 * It plays the module; a WebCLAP has nothing native to check (scan-rtld-now, threads: one thread here).
 */
import { CLAP_CORE_SPACE, CLAP_EVENT, CLAP_EVENT_IS_LIVE, writeExpression, writeHeader, writeMidi, writeNote, writeParam, writeTransport, type NoteAddress } from './clapEvents.js';
import { ClapHost, type ClapEvent, type ClapParam, type ClapPreset, type ClapTransport } from './host.js';
import { memoryImportOf } from './memoryImport.js';

export type ConformanceStatus = 'passed' | 'failed' | 'skipped' | 'warning';
export interface ConformanceResult {
  test: string;
  status: ConformanceStatus;
  details?: string;
}

// ---- the PRNG: xoshiro128++ from the validator's seed (the sequence is not rand's — no test compares to golden data) ----
class Rng {
  private s: Uint32Array;
  constructor(seed = 0x13376767) {
    // splitmix32 to fill the state
    this.s = new Uint32Array(4);
    let z = seed >>> 0;
    for (let i = 0; i < 4; i++) {
      z = (z + 0x9e3779b9) >>> 0;
      let t = z;
      t = Math.imul(t ^ (t >>> 16), 0x85ebca6b) >>> 0;
      t = Math.imul(t ^ (t >>> 13), 0xc2b2ae35) >>> 0;
      this.s[i] = (t ^ (t >>> 16)) >>> 0;
    }
  }
  u32(): number {
    const s = this.s;
    const rotl = (x: number, k: number) => ((x << k) | (x >>> (32 - k))) >>> 0;
    const result = (rotl((s[0] + s[3]) >>> 0, 7) + s[0]) >>> 0;
    const t = (s[1] << 9) >>> 0;
    s[2] ^= s[0];
    s[3] ^= s[1];
    s[1] ^= s[2];
    s[0] ^= s[3];
    s[2] ^= t;
    s[3] = rotl(s[3], 11);
    return result;
  }
  /** [0, 1) */
  unit(): number {
    return (this.u32() * 2 ** 21 + (this.u32() >>> 11)) / 2 ** 53;
  }
  /** an integer in [lo, hi] */
  int(lo: number, hi: number): number {
    return lo + Math.floor(this.unit() * (hi - lo + 1));
  }
  /** a float in [lo, hi] */
  float(lo: number, hi: number): number {
    return lo + this.unit() * (hi - lo);
  }
  bool(p: number): boolean {
    return this.unit() < p;
  }
  choose<T>(xs: readonly T[]): T | undefined {
    return xs.length ? xs[Math.floor(this.unit() * xs.length)] : undefined;
  }
  noise(n: number): Float32Array {
    return Float32Array.from({ length: n }, () => this.float(-1, 1));
  }
}

// ---- CLAP events as bytes (clap/events.h, wasm32) -------------------------------------------------------------------------
const EV = CLAP_EVENT;
const IS_LIVE = CLAP_EVENT_IS_LIVE;
/** An event of `size` bytes, written by the package's one encoder (clapEvents.ts) — as the host writes it. */
function raw(time: number, size: number, write: (d: DataView) => void): ClapEvent {
  const bytes = new Uint8Array(size);
  write(new DataView(bytes.buffer));
  return { time, type: 'raw', bytes };
}
function noteEvent(time: number, type: number, n: NoteAddress, velocity: number, flags = 0): ClapEvent {
  return raw(time, 40, (d) => writeNote(d, 0, time, type, n, velocity, flags));
}
function expressionEvent(time: number, n: NoteAddress, id: number, value: number, flags = 0): ClapEvent {
  return raw(time, 40, (d) => writeExpression(d, 0, time, n, id, value, flags));
}
function paramEvent(time: number, id: number, value: number, o: { flags?: number; space?: number; noteId?: number; port?: number; channel?: number; key?: number } = {}): ClapEvent {
  return raw(time, 48, (d) => writeParam(d, 0, time, id, value, o));
}
function midiEvent(time: number, port: number, data: [number, number, number], flags = 0): ClapEvent {
  return raw(time, 24, (d) => writeMidi(d, 0, time, port, data, flags));
}

// ---- the note generator (clap-validator src/tests/rng.rs NoteGenerator) --------------------------------------------------
interface Note {
  port: number;
  key: number;
  channel: number;
  noteId: number;
  live: boolean;
  choked: boolean;
}
type NoteType = 'clapOn' | 'clapOff' | 'clapChoke' | 'clapExpression' | 'midiOn' | 'midiOff' | 'midiChannelPressure' | 'midiPolyPressure' | 'midiPitchBend' | 'midiCc' | 'midiProgram';
class NoteGenerator {
  private active: Note[] = [];
  private nextId = 0;
  consistent = true;
  overlapping = false;
  wildcards = false;
  constructor(
    /** input note ports and whether each takes the CLAP and the MIDI dialect */
    private ports: { clap: boolean; midi: boolean }[],
    private range: [number, number] = [-6, 5],
  ) {}
  reset(): void {
    this.active = [];
    this.nextId = 0;
  }
  private randomNote(r: Rng): Note {
    return { port: r.int(0, 9), key: r.int(0, 127), channel: r.int(0, 15), noteId: r.int(0, 99), live: r.bool(0.1), choked: false };
  }
  /** A note-off's (choke's, expression's) target: its fields, each a wildcard with p = 0.1 when wildcards are on. */
  private filter(r: Rng, n: Note) {
    const w = (v: number) => (this.wildcards && r.bool(0.1) ? -1 : v);
    return { port: w(n.port), channel: w(n.channel), key: w(n.key), noteId: w(n.noteId) };
  }
  private matches(f: { port: number; channel: number; key: number; noteId: number }, n: Note): boolean {
    return (f.port < 0 || f.port === n.port) && (f.channel < 0 || f.channel === n.channel) && (f.key < 0 || f.key === n.key) && (f.noteId < 0 || f.noteId === n.noteId);
  }
  events(r: Rng, samples: number): ClapEvent[] {
    const out: ClapEvent[] = [];
    let at = Math.max(0, r.int(...this.range));
    while (at < samples) {
      const e = this.event(r, at);
      if (!e) break;
      out.push(e);
      at += Math.max(0, r.int(...this.range));
    }
    return out;
  }
  private event(r: Rng, time: number): ClapEvent | null {
    if (!this.ports.length) return null;
    const portIdx = r.int(0, this.ports.length - 1);
    const p = this.ports[portIdx];
    const types: NoteType[] = [
      ...(p.clap ? (['clapOn', 'clapOff', 'clapChoke', 'clapExpression'] as const) : []),
      ...(p.midi ? (['midiOn', 'midiOff', 'midiChannelPressure', 'midiPolyPressure', 'midiPitchBend', 'midiCc', 'midiProgram'] as const) : []),
    ];
    if (!types.length) return null;
    for (let tries = 0; tries < 1024; tries++) {
      const type = r.choose(types)!;
      const flagsOf = (n: Note) => (n.live ? IS_LIVE : 0);
      if (type === 'clapOn' || type === 'midiOn') {
        let note: Note;
        if (this.consistent) {
          note = { ...this.randomNote(r), noteId: this.nextId, port: portIdx };
          if (!this.overlapping && this.active.some((a) => a.port === note.port && a.channel === note.channel && a.key === note.key)) continue;
          this.active.push(note);
          this.nextId = (this.nextId + 1) | 0;
        } else note = this.randomNote(r);
        if (type === 'clapOn') return noteEvent(time, EV.noteOn, note, r.float(0, 1), flagsOf(note));
        const vel = Math.min(127, Math.max(0, Math.round(r.float(0, 1) * 127)));
        return midiEvent(time, portIdx, [0x90 | note.channel, note.key, vel], flagsOf(note));
      }
      if (type === 'clapOff' || type === 'clapChoke' || type === 'clapExpression' || type === 'midiOff' || type === 'midiPolyPressure') {
        let note: Note | undefined;
        if (this.consistent) {
          note = r.choose(type === 'clapChoke' ? this.active.filter((a) => !a.choked) : this.active);
          if (!note) continue;
        } else note = this.randomNote(r);
        if (type === 'midiOff') {
          const n = note;
          this.active = this.active.filter((a) => !(a.port === n.port && a.channel === n.channel && a.key === n.key));
          const vel = Math.min(127, Math.max(0, Math.round(r.float(0, 1) * 127)));
          return midiEvent(time, portIdx, [0x80 | n.channel, n.key, vel], flagsOf(n));
        }
        if (type === 'midiPolyPressure') return midiEvent(time, portIdx, [0xa0 | note.channel, note.key, r.int(0, 127)], flagsOf(note));
        const f = this.filter(r, note);
        if (type === 'clapOff') {
          this.active = this.active.filter((a) => !this.matches(f, a));
          return noteEvent(time, EV.noteOff, f, r.float(0, 1), flagsOf(note));
        }
        if (type === 'clapChoke') {
          for (const a of this.active) if (this.matches(f, a)) a.choked = true;
          return noteEvent(time, EV.choke, f, NaN, flagsOf(note));
        }
        const id = r.int(0, 6);
        const value = id === 0 ? r.float(0, 4) : id === 2 ? r.float(-128, 128) : r.float(0, 1);
        return expressionEvent(time, f, id, value, flagsOf(note));
      }
      const chan = r.int(0, 15);
      if (type === 'midiChannelPressure') return midiEvent(time, portIdx, [0xd0 | chan, r.int(0, 127), 0]);
      if (type === 'midiPitchBend') {
        // (a value in [-1, 1] as the 14 bits of a pitch bend, centre 8192 — the validator's conversion was not read)
        const v = Math.min(16383, Math.max(0, Math.round((r.float(-1, 1) + 1) * 8191.5)));
        return midiEvent(time, portIdx, [0xe0 | chan, v & 127, v >> 7]);
      }
      if (type === 'midiCc') return midiEvent(time, portIdx, [0xb0 | chan, r.int(0, 127), r.int(0, 127)]);
      return midiEvent(time, portIdx, [0xc0 | chan, r.int(0, 127), 0]);
    }
    throw new Error('Unable to generate a random note event after 1024 tries');
  }
  /** Every active note released at `time` (choked ones too). */
  stopAll(time: number): ClapEvent[] {
    const out = this.active.map((n) =>
      this.ports[n.port]?.clap ? noteEvent(time, EV.noteOff, n, 0) : midiEvent(time, n.port, [0x80 | n.channel, n.key, 0]),
    );
    this.active = [];
    return out;
  }
}

// ---- the param fuzzer (rng.rs ParamFuzzer) ---------------------------------------------------------------------------------
function randomValue(r: Rng, p: ClapParam): number {
  const v = r.float(p.min, p.max);
  return p.stepped ? Math.round(v) : v;
}
/** The params a host may set — the validator leaves out the read-only ones (a plugin's outputs: our bargraphs). */
const settable = (params: readonly ClapParam[]) => params.filter((p) => !p.readonly);
function randomizeParamsAt(r: Rng, params: readonly ClapParam[], time: number, snap = false): ClapEvent[] {
  // (each event its flags as the validator gives them)
  return settable(params).map((p) =>
    paramEvent(time, p.id, snap ? (r.bool(0.5) ? p.min : p.max) : randomValue(r, p), { flags: p.automatable ? 0 : IS_LIVE }),
  );
}
function fuzzEvents(r: Rng, all: readonly ClapParam[], samples: number): ClapEvent[] {
  const params = settable(all);
  // (the validator's generate_events: the -10..=20 loop decides how many; every event at 0; no param is modulatable here)
  const out: ClapEvent[] = [];
  let at = Math.max(0, r.int(-10, 20));
  while (at < samples && params.length) {
    const p = r.choose(params)!;
    out.push(paramEvent(0, p.id, randomValue(r, p), { flags: p.automatable ? 0 : IS_LIVE }));
    at += Math.max(0, r.int(-10, 20));
  }
  return out;
}

// ---- the transport (rng.rs TransportFuzzer; its state and mapping as the CLAP header has them) -----------------------------
interface Transport {
  playing: boolean;
  recording: boolean;
  tsig: [number, number] | null;
  tempo: [number, number] | null; // bpm, ramp (bpm a sample)
  seconds: number | null;
  beats: number | null;
  samplePos: number | null;
  freerun: boolean;
}
const TRANSPORT_DEFAULT = (): Transport => ({ playing: false, recording: false, tsig: [4, 4], tempo: [120, 0], seconds: 0, beats: 0, samplePos: 0, freerun: false });
function mutateTransport(r: Rng, t: Transport): void {
  if (r.bool(0.2)) t.playing = !t.playing;
  if (r.bool(0.2)) t.recording = !t.recording;
  if (r.bool(0.2)) t.tsig = r.bool(0.5) ? null : [r.int(1, 16), r.int(1, 4)];
  if (r.bool(0.2)) t.tempo = r.bool(0.5) ? null : [r.float(40, 480), 0];
  if (t.tempo && r.bool(0.2)) t.tempo = [Math.max(t.tempo[0], 20), r.float(-0.01, 0.01)];
  if (r.bool(0.2)) {
    t.seconds = r.bool(0.5) ? null : r.float(0, 60);
    t.beats = r.bool(0.5) ? null : r.float(0, 240);
    t.samplePos = r.bool(0.5) ? null : (t.samplePos ?? 0) + r.int(0, 100000);
  }
  if (!t.tempo) t.beats = null;
  if (!t.playing && t.tempo) t.tempo = [t.tempo[0], 0];
}
function advanceTransport(t: Transport, samples: number, sr: number): void {
  if (!t.playing) return;
  const secs = samples / sr;
  if (t.seconds !== null) t.seconds += secs;
  if (t.beats !== null && t.tempo) t.beats += (secs * t.tempo[0]) / 60;
  if (t.samplePos !== null) t.samplePos += samples;
  if (t.tempo) t.tempo = [Math.min(Math.max(t.tempo[0] + t.tempo[1] * samples, 1), 10000), t.tempo[1]];
}
const FIXED = (x: number) => BigInt(Math.round(x * 2147483648));
function clapTransport(t: Transport): ClapTransport {
  const flags = (t.tempo ? 1 : 0) | (t.beats !== null ? 2 : 0) | (t.seconds !== null ? 4 : 0) | (t.tsig ? 8 : 0) | (t.playing ? 16 : 0) | (t.recording ? 32 : 0);
  return {
    flags, songPosBeats: FIXED(t.beats ?? 0), songPosSeconds: FIXED(t.seconds ?? 0), tempo: t.tempo?.[0] ?? 0, tempoInc: t.tempo?.[1] ?? 0,
    loopStartBeats: 0n, loopEndBeats: 0n, loopStartSeconds: 0n, loopEndSeconds: 0n, barStart: 0n, barNumber: 0,
    tsigNum: t.tsig?.[0] ?? 0, tsigDenom: t.tsig?.[1] ?? 0,
  };
}
function transportEvent(time: number, t: Transport): ClapEvent {
  const c = clapTransport(t);
  const bytes = new Uint8Array(104);
  const b = new DataView(bytes.buffer);
  writeHeader(b, 0, 104, time, EV.transport);
  writeTransport(b, 0, c);
  return { time, type: 'raw', bytes };
}

// ---- the process scope (clap-validator src/plugin/process.rs) --------------------------------------------------------------
/** The quiet NaN the validator writes into an output before each block: what is still there the plugin did not write. */
const UNWRITTEN = 0x7fc01234;
const F32_MIN_POSITIVE = 1.17549435e-38;
class Fail extends Error {}
const fail = (text: string): never => {
  throw new Fail(text);
};

class Scope {
  transport: Transport = TRANSPORT_DEFAULT();
  checkDenormals = true;
  /** The last block's outputs (its frames). */
  outputs: Float32Array[] = [];
  private state: 'deactivated' | 'activated' | 'processing' = 'deactivated';
  private inputs: Float32Array[];
  constructor(
    private host: ClapHost,
    readonly frames: number,
    readonly sampleRate = 44100,
  ) {
    this.inputs = Array.from({ length: host.audioIn }, () => new Float32Array(frames));
  }
  noise(r: Rng): void {
    for (const c of this.inputs) c.set(r.noise(this.frames));
  }
  silence(): void {
    for (const c of this.inputs) c.fill(0);
  }
  /** Every input channel filled by `f` (the denormal test's). */
  fillInputs(f: () => number): void {
    for (const c of this.inputs) for (let i = 0; i < c.length; i++) c[i] = f();
  }
  activate(): void {
    if (this.state === 'deactivated') {
      this.host.activate(this.sampleRate, this.frames);
      this.state = 'activated';
    }
    if (this.state === 'activated') {
      if (!this.host.startProcessing()) fail("'clap_plugin::start_processing()' returned false");
      this.state = 'processing';
    }
  }
  /** One block of `n` (the scope's frames by default), checked as the validator checks each call. */
  run(events: ClapEvent[] = [], n = this.frames): number {
    if (n < 1 || n > this.frames) throw new Error('a block of 1..frames');
    if (events.some((e) => e.time >= n)) throw new Error('The input event queue contains events beyond the current processing block size');
    this.activate();
    this.host.setTransportFull(this.transport.freerun ? null : clapTransport(this.transport));
    this.host.pushed();
    const before = this.inputs.map((c) => c.slice());
    const r = this.host.processChecked(n, [...events].sort((a, b) => a.time - b.time), this.inputs, UNWRITTEN);
    if (r.status === 0) fail('The plugin returned CLAP_PROCESS_ERROR');
    this.outputs = r.outputs.map((c) => c.slice(0, n));
    advanceTransport(this.transport, n, this.sampleRate);
    // inputs untouched (out of place)
    r.inputs.forEach((c, ch) => {
      for (let i = 0; i < c.length; i++)
        if (!Object.is(c[i], before[ch][i]) && !(Number.isNaN(c[i]) && Number.isNaN(before[ch][i])))
          fail(`The plugin has overwritten an input buffer (index 0) during out-of-place processing, at channel ${ch} and sample index ${i}.`);
    });
    const port = 0;
    r.outputs.forEach((c, ch) => {
      const bits = new Uint32Array(c.buffer, c.byteOffset, c.length);
      if ((r.constantMask >> BigInt(ch)) & 1n) {
        let [lo, hi] = [Infinity, -Infinity];
        for (let i = 0; i < c.length; i++) {
          const a = Math.abs(c[i]);
          if (a < lo) lo = a;
          if (a > hi) hi = a;
        }
        const range = (hi - lo) * 0.5;
        if (!(range < 0.001)) fail(`The output channel ${ch} of port ${port} is not constant despite the constant flag being set (${(20 * Math.log10(range)).toFixed(2)} dBFS).`);
      }
      for (let i = 0; i < n; i++) {
        const x = c[i];
        const subnormal = x !== 0 && Math.abs(x) < F32_MIN_POSITIVE;
        if (Number.isFinite(x) && !(subnormal && this.checkDenormals)) continue;
        if (subnormal) fail(`The sample written to output port ${port}, channel ${ch}, and sample index ${i} is subnormal (${x}).`);
        if (bits[i] === UNWRITTEN) fail(`The sample at output port ${port}, channel ${ch}, and sample index ${i} was left unwritten.`);
        fail(`The sample written to output port ${port}, channel ${ch}, and sample index ${i} is ${x}.`);
      }
      for (let i = n; i < c.length; i++)
        if (bits[i] !== UNWRITTEN) fail(`The plugin has overwritten a sample beyond the current processing block size at channel ${ch} and sample index ${i}. The block size is ${n}.`);
    });
    let last = 0;
    for (const e of this.host.pushed()) {
      if (e.time < last) fail(`The plugin output an event for sample ${e.time} after it had previously output an event for sample ${last}.`);
      if (e.time >= n) fail(`The plugin output an event for sample ${e.time} but the audio buffer only contains ${n} samples.`);
      if (e.space === CLAP_CORE_SPACE && e.type === EV.transport) fail('The plugin emitted a transport event during processing, which is not allowed.');
      last = e.time;
    }
    return r.status;
  }
  reset(): void {
    if (this.state !== 'deactivated') this.host.reset();
  }
  deactivate(): void {
    if (this.state === 'processing') this.host.stopProcessing();
    if (this.state !== 'deactivated') this.host.deactivate();
    this.state = 'deactivated';
  }
}

// ---- the tests --------------------------------------------------------------------------------------------------------------
const BUFFER = 512;
type Make = () => ClapHost;
type Test = (make: Make, r: Rng) => ConformanceResult['status'] | { status: ConformanceStatus; details?: string } | void;
const skip = (details: string) => ({ status: 'skipped' as const, details });
const noteScopeEvents = (h: ClapHost) => (h.notes ? [{ clap: true, midi: true }] : []);

/** param_compare_approx: a stepped param by its rounded value, else by its place in the range (1e-4). */
function approx(p: ClapParam, a: number, b: number): boolean {
  if (p.stepped) return Math.round(a) === Math.round(b);
  return Math.abs((a - p.min) / (p.max - p.min) - (b - p.min) / (p.max - p.min)) <= 1e-4;
}
function values(h: ClapHost): Map<number, number> {
  // param_get_values: every param the plugin lists, read-only ones too — as the validator compares them (params.rs at
  // 152b982, the 0.4.1 release, and at 5bc2ef3727: no filter). Only its ParamFuzzer leaves read-only params out.
  return new Map(h.params.map((p) => [p.id, h.value(p.id)]));
}
/** param_generate_diff: params whose texts (or, without texts, values) differ — the first five, and how many more. */
function diff(h: ClapHost, a: Map<number, number>, b: Map<number, number>): string | null {
  const lines: string[] = [];
  const show = (p: ClapParam, v: number | undefined) => {
    if (v === undefined) return 'missing';
    const t = h.valueToText(p.id, v);
    return t !== null ? `${t} (${v.toFixed(4)})` : v.toFixed(4);
  };
  for (const p of h.params) {
    const [x, y] = [a.get(p.id), b.get(p.id)];
    const tx = x === undefined ? null : h.valueToText(p.id, x);
    const ty = y === undefined ? null : h.valueToText(p.id, y);
    const same = (tx !== null && ty !== null && tx === ty) || (x !== undefined && y !== undefined && approx(p, x, y));
    if (!same) lines.push(` - ${p.name} (${p.id}) - ${show(p, x)} vs ${show(p, y)}`);
  }
  if (!lines.length) return null;
  return lines.length > 5 ? `${lines.slice(0, 5).join('\n')}\n...and ${lines.length - 5} more` : lines.join('\n');
}

const TESTS: Record<string, Test> = {
  // -- library
  'query-nonexistent-factory': (make, r) => {
    const h = make();
    for (let i = 0; i < 10; i++) {
      const id = `foo-factory-${r.u32()}${r.u32()}`;
      if (h.hasFactory(id))
        fail(`Querying a factory with the non-existent factory ID '${id}' should return a null pointer, but the plugin returned a non-null pointer instead. The plugin may be unconditionally returning the plugin factory.`);
    }
  },
  'create-id-with-trailing-garbage': (make) => {
    const h = make();
    const fake = `${h.descriptor.id}x1`;
    if (h.creates(fake)) fail(`Creating a plugin instance with a non-existent plugin ID '${fake}' should return a null pointer, but it did not.`);
  },
  'scan-rtld-now': () => skip('This test is only relevant to Unix-like platforms (a native library; a WebCLAP has none)'),
  'preset-discovery-crawl': (make) => (presetsOf(make()) ? undefined : NO_PRESET_FACTORY),
  'preset-discovery-descriptor-consistency': (make) => {
    const found = presetsOf(make());
    if (!found) return NO_PRESET_FACTORY;
    const other = found.providers.find((p) => !p.sameDescriptor);
    if (other)
      fail(`The 'clap_preset_discovery_provider_descriptor' stored on '${other.id}'s 'clap_preset_discovery_provider' object contains different values than the one returned by the factory.`);
  },
  'preset-discovery-load': (make) => {
    const h = make();
    const found = presetsOf(h);
    if (!found) return NO_PRESET_FACTORY;
    // (the presets of each CLAP plugin id, loaded into one instance of it, a block processed after each)
    const byPlugin = new Map<string, ClapPreset[]>();
    for (const p of found.presets) for (const { abi, id } of p.pluginIds) if (abi === 'clap') byPlugin.set(id, [...(byPlugin.get(id) ?? []), p]);
    for (const [id, presets] of byPlugin) {
      const plugin = h.another(id);
      if (!plugin.hasExtension('clap.preset-load/2')) return skip(`'${id}' does not implement the 'preset-load' extension.`);
      for (const p of presets) {
        const errorsBefore = plugin.toldHost.presetErrors.length;
        const ok = plugin.loadPreset(p);
        const told = plugin.toldHost.presetErrors.slice(errorsBefore);
        if (told.length) fail(`An error occurred while loading the preset '${p.name}' for plugin '${id}': ${told.join('; ')}`);
        if (!ok) fail(`Could not load the preset '${p.name}' for plugin '${id}'`);
        plugin.activate(44100, 512);
        plugin.startProcessing();
        plugin.process([]);
        plugin.stopProcessing();
        plugin.deactivate();
      }
      plugin.destroy();
    }
  },
  // -- descriptor
  'descriptor-consistency': (make) => {
    const h = make();
    if (JSON.stringify(h.descriptorFields('factory')) !== JSON.stringify(h.descriptorFields('instance')))
      return { status: 'failed', details: `The 'clap_plugin_descriptor' stored on '${h.descriptor.id}'s 'clap_plugin' object contains different values than the one returned by the factory.` };
  },
  'features-categories': (make) => {
    const f = make().descriptor.features;
    if (!f.some((x) => ['instrument', 'audio-effect', 'note-detector', 'note-effect', 'analyzer'].includes(x)))
      fail('The plugin needs to have at least one of the following plugin category features: "instrument", "audio-effect", "note-effect", or "analyzer".');
  },
  'features-duplicates': (make) => {
    const f = make().descriptor.features;
    if (new Set(f).size !== f.length) fail(`The plugin has duplicate features: ${JSON.stringify([...f].sort())}`);
  },
  // -- processing
  'process-audio-basic-out-of-place': (make, r) => {
    const s = new Scope(make(), BUFFER);
    for (let k = 0; k < 5; k++) {
      s.noise(r);
      s.run();
    }
    s.deactivate();
  },
  'process-audio-basic-in-place': (make, r) => {
    // (this plugin's ports declare no in-place pair — clap_audio_port_info.in_place_pair is CLAP_INVALID_ID — so a host
    // gives it separate buffers, as the validator's in-place buffers then are)
    const s = new Scope(make(), BUFFER);
    for (let k = 0; k < 5; k++) {
      s.noise(r);
      s.run();
    }
    s.deactivate();
  },
  'process-audio-double-out-of-place': () => skip('The plugin does not support 64-bit floating point audio.'),
  'process-audio-double-in-place': () => skip('The plugin does not support 64-bit floating point audio.'),
  'process-audio-denormals': (make, r) => {
    const h = make();
    if (!h.audioIn) return skip("The plugin implements the 'audio-ports' extension but it does not have any input audio ports.");
    const notes = new NoteGenerator(noteScopeEvents(h), [-4, 64]);
    const phase = (fill: boolean) => {
      const s = new Scope(h, BUFFER);
      s.checkDenormals = false;
      const t0 = performance.now();
      for (let k = 0; k < 50; k++) {
        const ev = notes.events(r, BUFFER);
        if (fill) s.fillInputs(() => r.float(-F32_MIN_POSITIVE, F32_MIN_POSITIVE));
        else s.noise(r);
        s.run(ev);
      }
      s.deactivate();
      return performance.now() - t0;
    };
    const ratio = phase(true) / phase(false);
    if (ratio > 2) return { status: 'warning', details: `The plugin took ${ratio.toFixed(2)}x longer to process denormals, you should set flush-to-zero flags or avoid denormals in some other way.` };
    if (ratio > 1.2) return { status: 'passed', details: `The plugin took ${ratio.toFixed(2)}x longer to process denormals` };
  },
  'process-sleep-constant-mask': (make, r) => {
    const h = make();
    const s = new Scope(h, BUFFER);
    const notes = new NoteGenerator(noteScopeEvents(h), [-4, 64]);
    s.silence();
    s.run();
    s.noise(r);
    s.run(notes.events(r, BUFFER));
    s.silence();
    s.run(notes.stopAll(0));
    for (let k = 1; k < 38; k++) s.run();
    s.deactivate();
    // (the check that a channel flagged constant is so ran on every block — Scope.run)
    return { status: 'passed', details: 'Every output channel flagged constant was constant' };
  },
  'process-sleep-process-status': (make, r) => {
    const h = make();
    const s = new Scope(h, BUFFER);
    const notes = new NoteGenerator(noteScopeEvents(h), [-4, 64]);
    let sleeping = false;
    let slept = false;
    let quietTime = 0;
    for (const quiet of [true, false, true, false, true, true])
      for (let k = 0; k < 10; k++) {
        let ev: ClapEvent[];
        if (quiet) {
          ev = notes.stopAll(0);
          s.silence();
        } else {
          ev = notes.events(r, BUFFER);
          s.noise(r);
        }
        const status = s.run(ev);
        slept ||= sleeping;
        if (status === 1) sleeping = false;
        else if (status === 4) sleeping = true;
        else if (status === 3) {
          const tail = h.tail();
          if (tail === null) fail("Plugin returned `CLAP_PROCESS_TAIL` process status but does not implement the 'tail' extension.");
          sleeping = tail! < quietTime;
          quietTime = quiet ? quietTime + BUFFER : 0;
        }
      }
    s.deactivate();
    if (!slept) return { status: 'passed', details: 'The plugin never went to sleep during the test.' };
  },
  'process-note-out-of-place-basic': (make, r) => noteTest(make, r, false, false),
  'process-note-inconsistent': (make, r) => noteTest(make, r, true, false),
  'process-note-wildcard': (make, r) => noteTest(make, r, false, true),
  'process-varying-sample-rates': (make, r) => {
    const h = make();
    for (const sr of [8000, 22050, 44100, 48000, 88200, 96000, 192000, 384000, 768000, 1234.5678, 12345.678, 45678.901, 123456.78]) {
      const notes = new NoteGenerator(noteScopeEvents(h), [-4, 64]);
      const s = new Scope(h, BUFFER, sr);
      try {
        for (let k = 0; k < 5; k++) {
          s.noise(r);
          s.run(notes.events(r, BUFFER));
        }
      } catch (e) {
        throw e instanceof Fail ? new Fail(`Error while processing with ${sr.toFixed(2)}hz sample rate: ${e.message}`) : e;
      }
      s.deactivate();
    }
  },
  'process-varying-block-sizes': (make, r) => {
    for (const size of [1, 256, 1024, 4096, 16384, 1536, 10, 17, 2027]) {
      const h = make();
      const notes = new NoteGenerator(noteScopeEvents(h), [-4, 64]);
      const s = new Scope(h, size);
      try {
        for (let k = 0; k < Math.min(Math.floor(16384 / size), 5); k++) {
          s.noise(r);
          s.run(notes.events(r, size));
        }
      } catch (e) {
        throw e instanceof Fail ? new Fail(`Error while processing with buffer size of ${size}: ${e.message}`) : e;
      }
      s.deactivate();
    }
  },
  'process-random-block-sizes': (make, r) => {
    const h = make();
    const s = new Scope(h, 2048);
    const notes = new NoteGenerator(noteScopeEvents(h), [-4, 64]);
    for (let k = 0; k < 20; k++) {
      const block = r.bool(0.8) ? r.int(2, 2048) : 1;
      s.noise(r);
      try {
        s.run(notes.events(r, block), block);
      } catch (e) {
        throw e instanceof Fail ? new Fail(`Error while processing with buffer size of ${block}: ${e.message}`) : e;
      }
    }
    s.deactivate();
  },
  'process-reset-reactivate': (make, r) => {
    const h = make();
    const s = new Scope(h, BUFFER);
    const notes = new NoteGenerator(noteScopeEvents(h), [-4, 64]);
    s.noise(r);
    s.run(notes.events(r, BUFFER));
    s.deactivate();
    notes.reset();
    s.noise(r);
    s.run(notes.events(r, BUFFER));
    s.reset();
    notes.reset();
    s.noise(new Rng());
    s.run(notes.events(new Rng(), BUFFER));
    s.deactivate();
  },
  'layout-audio-ports-activation': () => skip("The plugin does not implement the 'audio-ports-activation' extension."),
  'layout-audio-ports-config': () => skip("The plugin does not implement the 'audio-ports-config' extension."),
  'layout-configurable-audio-ports': () => skip("The plugin does not implement the 'configurable-audio-ports' extension."),
  // -- params
  'param-conversions': (make) => {
    const h = make();
    const n = h.params.length;
    if (!n) return skip("The plugin implements the 'params' extension, but does not have any parameters.");
    const per = Math.min(Math.max(Math.ceil(4000 / n), 5), 100);
    const expected = n * per;
    let [v2t, t2v] = [0, 0];
    const failedV2t: string[] = [];
    const failedT2v: string[] = [];
    for (const p of h.params)
      for (let i = 0; i < per; i++) {
        const v0 = p.min + ((p.max - p.min) * i) / (per - 1);
        const t0 = h.valueToText(p.id, v0);
        if (t0 === null) {
          failedV2t.push(`\n - ${p.name}: ${v0.toFixed(4)}`);
          break;
        }
        v2t++;
        const v1 = h.textToValue(p.id, t0);
        if (v1 === null) {
          failedT2v.push(`\n - ${p.name}: '${t0}'`);
          continue;
        }
        t2v++;
        const t1 = h.valueToText(p.id, v1);
        if (t1 === null) fail(`Failure in repeated value to text conversion for parameter ${p.id} ('${p.name}')`);
        if (t0 !== t1) fail(`Converting ${v0} to a string, back to a value, and then back to a string again for parameter '${p.name}' (${p.id}) results in '${t0}' -> ${v1} -> '${t1}', which is not consistent.`);
        const v2 = h.textToValue(p.id, t1!);
        if (v2 === null) fail(`Failure in repeated text to value conversion for parameter ${p.id} ('${p.name}')`);
        if (v2 !== v1) fail(`Converting ${v0} to a string, back to a value, back to a string, and then back to a value again for parameter '${p.name}' (${p.id}) results in '${t0}' -> ${v1} -> '${t1}' -> ${v2}, which is not consistent.`);
      }
    if (v2t === 0 || t2v === 0) return { status: 'passed', details: 'The plugin does not support text-to-value and value-to-text parameter conversions' };
    if (v2t !== expected) fail(`'clap_plugin_params::value_to_text()' returned true for ${v2t} out of ${expected} calls. This function is expected to be supported for either none of the parameters or for all of them. Examples of failing conversions were: ${failedV2t.slice(0, 10).join('')}`);
    if (t2v !== expected) fail(`'clap_plugin_params::text_to_value()' returned true for ${t2v} out of ${expected} calls. This function is expected to be supported for either none of the parameters or for all of them. Examples of failing conversions were: ${failedT2v.slice(0, 10).join('')}`);
  },
  'param-set-events': (make) => paramSetTest(make),
  'param-set-no-cookies': (make) => paramSetTest(make),
  'param-set-wrong-namespace': (make, r) => {
    const h = make();
    const initial = values(h);
    const ev = randomizeParamsAt(r, h.params, 0).map((e) => {
      const b = (e as { bytes: Uint8Array }).bytes;
      new DataView(b.buffer).setUint16(8, 0xb33f, true);
      return e;
    });
    const s = new Scope(h, BUFFER);
    s.noise(r);
    s.run(ev);
    s.deactivate();
    const actual = values(h);
    if ([...initial].some(([id, v]) => actual.get(id) !== v))
      return { status: 'failed', details: 'Sending events with type ID 5 (CLAP_EVENT_PARAM_VALUE) and namespace ID 0xb33f to the plugin caused its parameter values to change. This should not happen. The plugin may not be checking the event\'s namespace ID.' };
  },
  'param-fuzz-basic': (make, r) => paramFuzz(make, r, false),
  'param-fuzz-bounds': (make, r) => paramFuzz(make, r, true),
  'param-fuzz-sample-accurate': (make, r) => {
    const h = make();
    const notes = new NoteGenerator(noteScopeEvents(h), [-1, 128]);
    for (const interval of [1000, 100, 10]) {
      const s = new Scope(h, BUFFER);
      let cur = 0;
      for (let step = 0; step < Math.ceil((interval * 4) / BUFFER); step++) {
        const ev: ClapEvent[] = [];
        while (cur < BUFFER) {
          ev.push(...randomizeParamsAt(r, h.params, cur));
          cur += interval;
        }
        cur -= BUFFER;
        s.noise(r);
        s.run([...ev, ...notes.events(r, BUFFER)]);
      }
      s.deactivate();
    }
  },
  'param-fuzz-modulation': (make, r) => {
    const h = make();
    if (!h.params.length) return;
    // (no param of this plugin is modulatable or poly-automatable: the validator's note generator then draws no param events)
    const notes = new NoteGenerator(noteScopeEvents(h));
    const s = new Scope(h, BUFFER);
    s.noise(r);
    s.run([...fuzzEvents(r, h.params, BUFFER), ...notes.events(r, BUFFER)]);
    s.deactivate();
  },
  'param-default-values': (make) => {
    const h = make();
    for (const p of h.params) {
      const v = h.value(p.id);
      if (!approx(p, v, p.init)) fail(`The default value for parameter ${p.id} ('${p.name}') is ${p.init}, but the actual parameter value after initialization is ${v}.`);
    }
  },
  // -- state
  'state-invalid-empty': (make) => {
    if (make().loadState(new Uint8Array(0)))
      return { status: 'warning', details: "The plugin returned true when 'clap_plugin_state::load()' was called when an empty state, this is likely a bug." };
  },
  'state-invalid-random': (make, r) => {
    const h = make();
    let ok = false;
    for (let k = 0; k < 3; k++) {
      const bytes = new Uint8Array(1 << 20);
      for (let i = 0; i < bytes.length; i += 4) new DataView(bytes.buffer).setUint32(i, r.u32(), true);
      ok ||= h.loadState(bytes);
    }
    if (ok) return { status: 'warning', details: 'The plugin loaded random bytes successfully, which is unexpected, but the plugin did not crash.' };
  },
  'state-reproducibility-basic': (make, r) => stateTest(make, r, false, false),
  'state-reproducibility-buffered': (make, r) => stateTest(make, r, true, false),
  'state-reproducibility-binary': (make, r) => stateTest(make, r, false, true),
  // -- transport
  'transport-null': (make, r) => {
    const h = make();
    const notes = new NoteGenerator(noteScopeEvents(h), [-1, 128]);
    const s = new Scope(h, 128);
    for (let k = 0; k < 5; k++) {
      s.transport.freerun = true;
      const ev = notes.events(r, 128);
      s.noise(r);
      s.run(ev);
    }
    s.deactivate();
  },
  'transport-fuzz': (make, r) => {
    const h = make();
    const notes = new NoteGenerator(noteScopeEvents(h), [-1, 128]);
    const s = new Scope(h, 128);
    for (let k = 0; k < 80; k++) {
      mutateTransport(r, s.transport);
      const ev = notes.events(r, 128);
      s.noise(r);
      s.run(ev);
    }
    s.deactivate();
  },
  'transport-fuzz-sample-accurate': (make, r) => {
    for (const interval of [1000, 100, 1]) {
      const h = make();
      const notes = new NoteGenerator(noteScopeEvents(h), [-1, 128]);
      const s = new Scope(h, 128);
      const state = TRANSPORT_DEFAULT();
      let start = TRANSPORT_DEFAULT();
      let cur = 0;
      try {
        for (let k = 0; k < 20; k++) {
          s.transport = { ...start };
          const ev: ClapEvent[] = [];
          while (cur < 128) {
            if (cur + interval >= 128) {
              start = { ...state };
              advanceTransport(start, 128 - cur, s.sampleRate);
            }
            advanceTransport(state, interval, s.sampleRate);
            mutateTransport(r, state);
            ev.push(transportEvent(cur, state));
            cur += interval;
          }
          cur -= 128;
          s.noise(r);
          s.run([...ev, ...notes.events(r, 128)]);
        }
      } catch (e) {
        throw e instanceof Fail ? new Fail(`Error during sample-accurate transport test with interval of ${interval} samples: ${e.message}`) : e;
      }
      s.deactivate();
    }
  },
  // -- ours: what the validator does not ask
  'fw-two-instances': (make, r) => {
    // two plugins of one module (a DAW's two tracks through the wclap-bridge): each its own values, each sounding as a
    // plugin of a module of its own — a's values set, b's left; block by block, interleaved as a host plays tracks
    const a = make();
    const b = a.another();
    if (!a.params.length) return skip('The plugin has no parameters to tell two instances apart by.');
    const ev = randomizeParamsAt(r, a.params, 0);
    const [aloneA, aloneB] = [make(), make()];
    a.flush(ev);
    aloneA.flush(ev);
    if (settable(a.params).some((p) => b.value(p.id) !== aloneB.value(p.id))) fail('A value set on one plugin of the module changed another plugin of the same module.');
    const scopes = [a, b, aloneA, aloneB].map((h) => new Scope(h, BUFFER));
    const notes = new NoteGenerator(noteScopeEvents(a), [-4, 64]);
    for (let k = 0; k < 4; k++) {
      const evA = notes.events(r, BUFFER);
      for (const [i, sc] of scopes.entries()) {
        sc.fillInputs(() => 0);
        sc.noise(new Rng(k + 1));
        sc.run(i % 2 === 0 ? evA : []);
      }
      const same = (x: Float32Array[], y: Float32Array[]) => x.every((c, ch) => c.every((v, i) => Object.is(v, y[ch][i])));
      if (!same(scopes[0].outputs, scopes[2].outputs)) fail(`Block ${k}: a plugin sounded otherwise beside another plugin of the same module than alone.`);
      if (!same(scopes[1].outputs, scopes[3].outputs)) fail(`Block ${k}: the second plugin of the module sounded otherwise than a plugin of its own (it heard the first one's values or notes).`);
    }
    for (const sc of scopes) sc.deactivate();
  },
  'fw-memory-after-destroy': (make) => {
    // a host that makes and removes tracks: what a destroyed plugin took is the next one's — the module's memory stands
    const a = make();
    const cycle = () => {
      const b = a.another();
      b.activate(44100, BUFFER);
      b.startProcessing();
      b.process([]);
      b.stopProcessing();
      b.deactivate();
      b.destroy();
    };
    cycle();
    const after = a.memoryBytes();
    for (let k = 0; k < 20; k++) cycle();
    const grown = a.memoryBytes() - after;
    if (grown > 0) fail(`20 plugins made and destroyed grew the module's memory by ${grown} bytes: a destroyed plugin's memory is not given back.`);
  },
};

/** The preset tests (the validator's tests/plugin_library/preset_discovery.rs): a module without a preset-discovery
 *  factory skips them. */
const NO_PRESET_FACTORY = skip("The plugin does not implement the 'clap.preset-discovery-factory/2' factory.");
/** Its presets crawled (ClapHost.presets: what the validator's indexer and metadata receiver refuse, refused) — null: no
 *  factory. */
function presetsOf(h: ClapHost) {
  try {
    return h.presets();
  } catch (e) {
    return fail(`Error occurred while crawling presets: ${e instanceof Error ? e.message : String(e)}`);
  }
}
function noteTest(make: Make, r: Rng, inconsistent: boolean, wildcard: boolean) {
  const h = make();
  if (!h.notes) return skip("The plugin does not implement the 'note-ports' extension.");
  const notes = new NoteGenerator(noteScopeEvents(h));
  notes.consistent = !inconsistent;
  notes.wildcards = wildcard;
  // (no clap.voice-info: overlapping notes are not claimed)
  const s = new Scope(h, BUFFER);
  s.activate();
  for (let k = 0; k < 5; k++) {
    s.noise(r);
    s.run(notes.events(r, BUFFER));
  }
  s.deactivate();
}
function paramSetTest(make: Make) {
  const a = make();
  const initial = values(a);
  let events: ClapEvent[] = [];
  const r = new Rng();
  for (let k = 0; k < 100 && !events.length; k++) {
    const ev = randomizeParamsAt(r, a.params, 0);
    if (ev.some((e) => new DataView((e as { bytes: Uint8Array }).bytes.buffer).getFloat64(40, true) !== initial.get(new DataView((e as { bytes: Uint8Array }).bytes.buffer).getUint32(16, true)))) events = ev;
  }
  if (!events.length) return skip('The plugin does not have any automatable parameters');
  a.flush(events);
  const flushed = values(a);
  if ([...initial].every(([id, v]) => flushed.get(id) === v)) fail("After calling 'clap_plugin_params::flush()', the parameter values did not change");
  const b = a.another();
  const before = values(b);
  const s = new Scope(b, BUFFER);
  s.run(events);
  s.deactivate();
  const processed = values(b);
  if ([...before].every(([id, v]) => processed.get(id) === v)) fail("After sending parameter changes via 'clap_plugin::process()', the parameter values did not change");
  const d = diff(b, flushed, processed);
  if (d) fail(`The resulting parameter values after calling 'clap_plugin_params::flush()' were different from the resulting parameter values after sending the same parameter changes via 'clap_plugin::process()': \n${d}`);
}
function paramFuzz(make: Make, r: Rng, bounds: boolean) {
  const h = make();
  const notes = new NoteGenerator(noteScopeEvents(h), [-1, 128]);
  for (let k = 0; k < 50; k++) {
    const ev = randomizeParamsAt(r, h.params, 0, bounds);
    const s = new Scope(h, BUFFER);
    try {
      for (let b = 0; b < 5; b++) {
        s.noise(r);
        s.run([...(b === 0 ? ev : []), ...notes.events(r, BUFFER)]);
      }
    } catch (e) {
      throw e instanceof Fail ? new Fail(`Invalid output detected in parameter value permutation ${k} of 50: ${e.message}`) : e;
    }
    s.deactivate();
  }
}
function stateTest(make: Make, r: Rng, buffered: boolean, binary: boolean) {
  const one = make();
  one.flush(randomizeParamsAt(r, one.params, 0));
  const expectedVals = values(one);
  one.streamChunk = buffered ? 23 : 0;
  const expectedState = one.saveState();
  if (!expectedState) fail("'clap_plugin_state::save()' returned false");
  one.destroy();
  const two = make();
  const beforeVals = values(two);
  const rescans = two.rescansAsked;
  two.streamChunk = buffered ? 17 : 0;
  if (!two.loadState(expectedState!)) fail("'clap_plugin_state::load()' returned false");
  two.streamChunk = 0;
  const afterVals = values(two);
  const rescanned = two.rescansAsked > rescans;
  let d = diff(two, beforeVals, afterVals);
  if (!rescanned && d) fail(`After reloading the state, these parameter values changed without a rescan request: \n${d}`);
  d = diff(two, afterVals, expectedVals);
  if (d) fail(`After reloading the state, these parameter values do not match the previously saved values: \n${d}`);
  const actualState = two.saveState()!;
  if (binary && (actualState.length !== expectedState!.length || actualState.some((x, i) => x !== expectedState![i])))
    return { status: 'failed' as const, details: 'The saved state after loading differs from the original saved state.' };
}

/** Every test, in the validator's order (then ours): a module (compiled) or its bytes (then the scan's time includes its
 *  compile, as a host's scan does). `only`: just these. */
export async function conformance(plugin: WebAssembly.Module | Uint8Array<ArrayBuffer>, o: { only?: string[] } = {}): Promise<ConformanceResult[]> {
  const t0 = performance.now();
  const module = plugin instanceof WebAssembly.Module ? plugin : await WebAssembly.compile(plugin);
  // (an imported memory's limits are read from the bytes - a compiled module does not tell them)
  const memory = plugin instanceof WebAssembly.Module ? null : memoryImportOf(plugin);
  ClapHost.of(module, undefined, memory);
  const scan = Math.round(performance.now() - t0);
  const results: ConformanceResult[] = [];
  const want = (name: string) => !o.only || o.only.includes(name);
  if (want('scan-time'))
    results.push(scan <= 100 ? { test: 'scan-time', status: 'passed', details: `The plugin can be scanned in ${scan} milliseconds.` } : { test: 'scan-time', status: 'warning', details: `The plugin took ${scan} milliseconds to scan` });
  for (const [test, run] of Object.entries(TESTS)) {
    if (!want(test)) continue;
    try {
      const out = run(() => ClapHost.of(module, undefined, memory), new Rng());
      if (!out) results.push({ test, status: 'passed' });
      else if (typeof out === 'string') results.push({ test, status: out });
      else results.push({ test, ...out });
    } catch (e) {
      results.push({ test, status: 'failed', details: e instanceof Fail ? e.message : `${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}` });
    }
  }
  return results;
}
