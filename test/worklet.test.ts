// The worklet as an AudioWorklet runs it: its globals (AudioWorkletProcessor with a port, registerProcessor,
// sampleRate) made here, the processor driven block by block as the audio thread drives it, its port a MessageChannel's.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { bundleOf } from '../src/bundle.js';
import { ClapHost } from '../src/host.js';
import type { WorkletLoaded, WorkletMessage, WorkletReply } from '../src/workletMessages.js';

/** A message as a test sends it: a request's id given here when the test gives none. */
type Sent = WorkletMessage extends infer M ? (M extends { id: number } ? Omit<M, 'id'> & { id?: number } : M) : never;

const PLUGINS = path.join(import.meta.dirname, 'plugins/clack');
const SYNTH = path.join(PLUGINS, 'clack_plugin_polysynth.wasm');
const GAIN = path.join(PLUGINS, 'clack_plugin_gain.wasm');
/** A note effect (FaustWave's, test/plugins/faustwave/up-a-third.dsp): key 60 in, key 64 out. */
/** A note effect of two parts (test/plugins/faustwave/two-parts.dsp): key 60 in, 64 out on its first note output port;
 *  key 62 in, 67 out on its second. */
const TWO = path.join(import.meta.dirname, 'plugins/faustwave/two-parts.wclap.tar.gz');
const THIRD = path.join(import.meta.dirname, 'plugins/faustwave/up-a-third.wclap.tar.gz');

type Processor = { port: MessagePort; process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean };
let Ctor: new () => Processor;
let name = '';

beforeAll(async () => {
  const g = globalThis as Record<string, unknown>;
  g.sampleRate = 48000;
  g.AudioWorkletProcessor = class {
    port: MessagePort;
    constructor() {
      const { port1, port2 } = new MessageChannel();
      this.port = port1;
      (this as unknown as { main: MessagePort }).main = port2;
    }
  };
  g.registerProcessor = (n: string, c: new () => Processor) => {
    name = n;
    Ctor = c;
  };
  await import('../src/worklet.js');
});

/** A processor and its main thread's side: what it says, collected; a message sent; blocks played. */
function made() {
  const p = new Ctor();
  const main = (p as unknown as { main: MessagePort }).main;
  const heard: WorkletReply[] = [];
  /** The chain as the last `loaded` said it. */
  let last: WorkletLoaded | null = null;
  main.onmessage = (e: MessageEvent<WorkletReply>) => {
    heard.push(e.data);
    if (e.data.type === 'loaded') last = e.data;
  };
  /** The key of the plugin at place `at` of the chain (0: the first) — as the last `loaded` said. */
  const key = (at: number) => (at === 0 ? last!.key : last!.after[at - 1].key);
  const next = async (type: WorkletReply['type']) => {
    for (let i = 0; i < 200 && !heard.some((m) => m.type === type); i++) await new Promise((r) => setTimeout(r, 5));
    return heard.find((m) => m.type === type)!;
  };
  let asked = 0;
  const send = (m: Sent) => main.postMessage('id' in m || !['load', 'swap', 'remove'].includes(m.type) ? m : { ...m, id: ++asked });
  const settle = () => new Promise((r) => setTimeout(r, 20));
  const blocks = (n: number, input: Float32Array[] = []) => {
    const out: Float32Array[] = [];
    for (let i = 0; i < n; i++) {
      const o = [new Float32Array(128), new Float32Array(128)];
      p.process([input], [o]);
      // (a mono plugin's one channel on both outputs)
      if (o[0].some((v, j) => v !== o[1][j])) throw new Error('the outputs differ');
      out.push(o[0]);
    }
    return out;
  };
  return { send, next, settle, blocks, heard, key, close: () => main.close() };
}
const peak = (bs: Float32Array[]) => Math.max(...bs.map((b) => Math.max(...b.map(Math.abs))));

describe.skipIf(!existsSync(SYNTH) || !existsSync(GAIN))('the worklet: one plugin in an AudioWorklet', () => {
  it("registers the processor 'webclap-host'", () => {
    expect(name).toBe('webclap-host');
  });

  it('a mono synth loaded says itself, sounds on both outputs on a note from the main thread, and stops on stop', async () => {
    const w = made();
    w.send({ type: 'load', module: new Uint8Array(readFileSync(SYNTH)) });
    expect(await w.next('loaded')).toMatchObject({ type: 'loaded', notes: true, audioIn: 0, audioOut: 1 });
    expect(peak(w.blocks(4))).toBe(0);
    w.send({ type: 'events', events: [{ time: 500, type: 'on', key: 60, velocity: 0.9 }] });
    await w.settle();
    expect(peak(w.blocks(8))).toBeGreaterThan(0.01);
    w.send({ type: 'stop' });
    await w.settle();
    expect(peak(w.blocks(2))).toBe(0);
    w.close();
  });

  it('events with a time sound in the block that time falls in, on its frame — not before; a time past: the next block', async () => {
    const g = globalThis as Record<string, unknown>;
    const w = made();
    w.send({ type: 'load', module: new Uint8Array(readFileSync(SYNTH)) });
    await w.next('loaded');
    g.currentTime = 10;
    // (block 5 from now begins at 10 + 5 * 128 / 48000; the note 64 frames into it)
    w.send({ type: 'events', events: [{ time: 0, type: 'on', key: 60, velocity: 0.9 }], at: 10 + (5 * 128 + 64) / 48000 });
    await w.settle();
    const played: Float32Array[] = [];
    for (let i = 0; i < 8; i++) {
      g.currentTime = 10 + (i * 128) / 48000;
      played.push(...w.blocks(1));
    }
    expect(peak(played.slice(0, 5))).toBe(0);
    expect(Math.max(...played[5].slice(0, 64).map(Math.abs))).toBe(0);
    expect(peak(played.slice(5))).toBeGreaterThan(0.01);
    w.close();
    const v = made();
    v.send({ type: 'load', module: new Uint8Array(readFileSync(SYNTH)) });
    await v.next('loaded');
    v.send({ type: 'events', events: [{ time: 0, type: 'on', key: 62, velocity: 0.9 }], at: 3 });
    await v.settle();
    expect(peak(v.blocks(4))).toBeGreaterThan(0.01);
    v.send({ type: 'events', events: [{ time: 0, type: 'on', key: 62, velocity: 0.9 }], at: Number.NaN });
    expect(await v.next('refused')).toMatchObject({ type: 'refused', to: 'events' });
    v.close();
    // a time in the very next block: on its frame there too, not at the block's start
    const n = made();
    n.send({ type: 'load', module: new Uint8Array(readFileSync(SYNTH)) });
    await n.next('loaded');
    g.currentTime = 10;
    n.send({ type: 'events', events: [{ time: 0, type: 'on', key: 60, velocity: 0.9 }], at: 10 + 64 / 48000 });
    await n.settle();
    const [first] = n.blocks(1);
    expect(Math.max(...first.slice(0, 64).map(Math.abs))).toBe(0);
    expect(Math.max(...first.slice(64).map(Math.abs))).toBeGreaterThan(0);
    n.close();
    // what was to sound later goes with its chain: a plugin loaded after it hears none of it
    const d = made();
    d.send({ type: 'load', module: new Uint8Array(readFileSync(SYNTH)) });
    await d.next('loaded');
    g.currentTime = 10;
    d.send({ type: 'events', events: [{ time: 0, type: 'on', key: 60, velocity: 0.9 }], at: 12 });
    await d.settle();
    d.send({ type: 'load', module: new Uint8Array(readFileSync(SYNTH)) });
    for (let i = 0; i < 200 && d.heard.filter((m) => m.type === 'loaded').length < 2; i++) await d.settle();
    expect(d.heard.filter((m) => m.type === 'loaded').length).toBe(2);
    g.currentTime = 12;
    expect(peak(d.blocks(8))).toBe(0);
    d.close();
  });

  it('an effect plays its input through; a mono source feeds every channel it takes', async () => {
    const w = made();
    w.send({ type: 'load', module: new Uint8Array(readFileSync(GAIN)) });
    expect(await w.next('loaded')).toMatchObject({ notes: false, audioIn: 2, audioOut: 2 });
    const tone = new Float32Array(128).map((_, i) => 0.5 * Math.sin(i / 5));
    const [o] = w.blocks(1, [tone]);
    expect(peak([o])).toBeGreaterThan(0.1);
    w.close();
  });

  it('a second load replaces the first: the synth goes, the effect plays', async () => {
    const w = made();
    w.send({ type: 'load', module: new Uint8Array(readFileSync(SYNTH)) });
    await w.next('loaded');
    w.heard.length = 0;
    w.send({ type: 'load', module: new Uint8Array(readFileSync(GAIN)) });
    expect(await w.next('loaded')).toMatchObject({ notes: false, audioIn: 2 });
    w.send({ type: 'events', events: [{ time: 0, type: 'on', key: 60, velocity: 0.9 }] });
    await w.settle();
    expect(peak(w.blocks(8))).toBe(0);
    w.close();
  });

  it("events off CLAP's ranges or of no known type: the message refused, said so — the plugin plays on", async () => {
    const w = made();
    w.send({ type: 'load', module: new Uint8Array(readFileSync(SYNTH)) });
    await w.next('loaded');
    w.send({ type: 'events', events: [{ time: 0, type: 'on', key: 60, velocity: 100 }] });
    w.send({ type: 'events', events: [{ time: 0, type: 'bogus' } as never] });
    await w.settle();
    expect(w.heard.filter((m) => m.type === 'refused')).toEqual([
      { type: 'refused', to: 'events', error: "a note on at velocity 100 — CLAP's velocity is 0..1 (events.h)" },
      { type: 'refused', to: 'events', error: 'an event of type bogus' },
    ]);
    w.send({ type: 'events', events: [{ time: 0, type: 'on', key: 60, velocity: 0.9 }] });
    await w.settle();
    expect(peak(w.blocks(8))).toBeGreaterThan(0.01);
    expect(w.heard.some((m) => m.type === 'failed' || m.type === 'stopped')).toBe(false);
    w.close();
  });

  it('a module that is no plugin: failed, said; the worklet plays silence', async () => {
    const w = made();
    w.send({ type: 'load', module: new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]) });
    expect((await w.next('failed')) as { error: string }).toMatchObject({ type: 'failed', error: expect.any(String) });
    expect(peak(w.blocks(1))).toBe(0);
    w.close();
  });

  it('a plugin that fails while playing is gone with its chain, said once with its name (stopped — no request\'s answer); the worklet goes on', async () => {
    const w = made();
    w.send({ type: 'load', module: new Uint8Array(readFileSync(SYNTH)) });
    await w.next('loaded');
    // (an event the host cannot write: more bytes than an event has — passed in, refused by the host in the block)
    w.send({ type: 'events', events: [{ time: 0, type: 'raw', bytes: new Uint8Array(500) }] });
    await w.settle();
    w.blocks(3);
    await w.settle();
    expect(w.heard.filter((m) => m.type === 'failed' || m.type === 'stopped')).toEqual([{ type: 'stopped', name: 'Clack PolySynth Example', error: 'an event of at most 112 bytes' }]);
    // (gone: a note now is not played)
    w.send({ type: 'events', events: [{ time: 0, type: 'on', key: 60, velocity: 0.9 }] });
    await w.settle();
    expect(peak(w.blocks(8))).toBe(0);
    w.close();
  });
});

/** Its pitch, roughly: how often it rises through zero. */
const rises = (bs: Float32Array[]) => {
  let n = 0;
  let last = 0;
  for (const b of bs) for (const v of b) {
    if (last < 0 && v >= 0) n++;
    last = v;
  }
  return n;
};

describe.skipIf(!existsSync(SYNTH) || !existsSync(GAIN))('the worklet: a note effect, an instrument after it', () => {
  /** The synth played directly: key `key`, `n` blocks — what the chain is held against. */
  async function direct(key: number, n: number) {
    const w = made();
    w.send({ type: 'load', module: new Uint8Array(readFileSync(SYNTH)) });
    await w.next('loaded');
    w.send({ type: 'events', events: [{ time: 0, type: 'on', key, velocity: 0.9 }] });
    await w.settle();
    const out = w.blocks(n);
    w.close();
    return out;
  }

  it('the instrument plays the notes it sends, in the same block: 60 in, the synth sounds 64; a key it sends nothing for, silence', async () => {
    const { module } = await bundleOf(new Uint8Array(readFileSync(THIRD)));
    const w = made();
    w.send({ type: 'load', module, after: [{ module: new Uint8Array(readFileSync(SYNTH)) }] });
    expect(await w.next('loaded')).toMatchObject({ type: 'loaded', name: 'Up a Third', audioOut: 0, after: [{ name: expect.any(String), page: null }] });
    expect(peak(w.blocks(4))).toBe(0);
    w.send({ type: 'events', events: [{ time: 0, type: 'on', key: 61, velocity: 0.9 }] });
    await w.settle();
    expect(peak(w.blocks(8))).toBe(0);
    w.send({ type: 'events', events: [{ time: 0, type: 'on', key: 60, velocity: 0.9 }] });
    await w.settle();
    // (the first block: the note effect sends on its block's last frame — the synth starts there)
    const [first, ...rest] = w.blocks(201);
    expect(peak([first])).toBeGreaterThan(0);
    expect(peak(rest)).toBeGreaterThan(0.01);
    const [up, root] = [rises(await direct(64, 200)), rises(await direct(60, 200))];
    expect(Math.abs(rises(rest) - up)).toBeLessThanOrEqual(2);
    expect(up - root).toBeGreaterThan(20);
    // (its off, the off: 60 let go, the synth's 64 dies away)
    w.send({ type: 'events', events: [{ time: 0, type: 'off', key: 60, velocity: 0 }] });
    await w.settle();
    w.blocks(400);
    expect(peak(w.blocks(8))).toBe(0);
    expect(w.heard.some((m) => m.type === 'failed' || m.type === 'stopped')).toBe(false);
    w.close();
  });

  it('a chain notes cannot pass is refused at load and said — a plugin that sends none, an instrument that takes none — and what was loaded goes', async () => {
    const { module } = await bundleOf(new Uint8Array(readFileSync(THIRD)));
    const w = made();
    w.send({ type: 'load', module: new Uint8Array(readFileSync(GAIN)), after: [{ module: new Uint8Array(readFileSync(SYNTH)) }] });
    expect(((await w.next('failed')) as { error: string }).error).toMatch(/sends no notes \(no note output port\), only sound — .* takes no sound/);
    // (gone: the gain plays no input through)
    expect(peak(w.blocks(1, [new Float32Array(128).fill(0.5)]))).toBe(0);
    w.heard.length = 0;
    w.send({ type: 'load', module, after: [{ module: new Uint8Array(readFileSync(GAIN)) }] });
    expect(((await w.next('failed')) as { error: string }).error).toMatch(/takes no notes \(no note input port\) — it cannot play "Up a Third"'s/);
    w.send({ type: 'events', events: [{ time: 0, type: 'on', key: 60, velocity: 0.9 }] });
    await w.settle();
    expect(peak(w.blocks(4))).toBe(0);
    expect(w.heard.some((m) => m.type === 'loaded')).toBe(false);
    w.close();
  });

  it('another instrument after it: the one before goes with its sound, the new one plays the notes — said loaded', async () => {
    const { module } = await bundleOf(new Uint8Array(readFileSync(THIRD)));
    const w = made();
    w.send({ type: 'load', module, after: [{ module: new Uint8Array(readFileSync(SYNTH)) }] });
    await w.next('loaded');
    w.send({ type: 'events', events: [{ time: 0, type: 'on', key: 60, velocity: 0.9 }] });
    await w.settle();
    expect(peak(w.blocks(20))).toBeGreaterThan(0.01);
    w.heard.length = 0;
    // (the one before destroyed — once, and only it: the plugin plays on)
    const destroyed = vi.spyOn(ClapHost.prototype, 'destroy');
    w.send({ type: 'swap', key: w.key(1), module: new Uint8Array(readFileSync(SYNTH)) });
    expect(await w.next('loaded')).toMatchObject({ name: 'Up a Third', after: [{ name: expect.any(String), page: null }] });
    expect(destroyed).toHaveBeenCalledTimes(1);
    destroyed.mockRestore();
    // (its note, still held, was the one before's: gone with it)
    expect(peak(w.blocks(4))).toBe(0);
    w.send({ type: 'events', events: [{ time: 0, type: 'off', key: 60, velocity: 0 }] });
    await w.settle();
    w.blocks(2);
    w.send({ type: 'events', events: [{ time: 0, type: 'on', key: 60, velocity: 0.9 }] });
    await w.settle();
    expect(peak(w.blocks(20))).toBeGreaterThan(0.01);
    expect(w.heard.some((m) => m.type === 'failed' || m.type === 'stopped' || m.type === 'refused')).toBe(false);
    w.close();
  });

  it('an instrument that cannot be is refused, and the one before plays on: no notes taken, no plugin at all, none loaded with one', async () => {
    const { module } = await bundleOf(new Uint8Array(readFileSync(THIRD)));
    const w = made();
    w.send({ type: 'swap', key: 1, module: new Uint8Array(readFileSync(SYNTH)) });
    await w.settle();
    expect(w.heard).toEqual([{ type: 'refused', to: 'swap', id: 1, error: 'no plugin loaded — load the chain with it' }]);
    w.send({ type: 'load', module, after: [{ module: new Uint8Array(readFileSync(SYNTH)) }] });
    await w.next('loaded');
    w.heard.length = 0;
    // (the refused one made — the gain — destroyed; bytes that are no plugin make none)
    const destroyed = vi.spyOn(ClapHost.prototype, 'destroy');
    w.send({ type: 'swap', key: w.key(1), module: new Uint8Array(readFileSync(GAIN)) });
    w.send({ type: 'swap', key: w.key(1), module: new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]) });
    await w.settle();
    expect(destroyed).toHaveBeenCalledTimes(1);
    destroyed.mockRestore();
    const refused = w.heard.filter((m) => m.type === 'refused') as { error: string }[];
    expect(refused).toHaveLength(2);
    expect(refused[0].error).toMatch(/takes no notes \(no note input port\)/);
    w.send({ type: 'events', events: [{ time: 0, type: 'on', key: 60, velocity: 0.9 }] });
    await w.settle();
    expect(peak(w.blocks(40))).toBeGreaterThan(0.01);
    expect(w.heard.some((m) => m.type === 'failed' || m.type === 'stopped' || m.type === 'loaded')).toBe(false);
    w.close();
  });
});

/** A note effect that sends a controller beside its note (test/plugins/faustwave/sends-cc.dsp). */
const SENDS_CC = path.join(import.meta.dirname, 'plugins/faustwave/sends-cc.wclap.tar.gz');
describe.skipIf(!existsSync(SYNTH) || !existsSync(SENDS_CC))('the worklet: a note effect that sends MIDI beside its notes', () => {
  it('an instrument that takes only CLAP\'s notes is passed its notes, not the MIDI (a port is sent the dialects it lists)', async () => {
    const { module } = await bundleOf(new Uint8Array(readFileSync(SENDS_CC)));
    const got: string[] = [];
    const process = ClapHost.prototype.process;
    const spy = vi.spyOn(ClapHost.prototype, 'process').mockImplementation(function (this: ClapHost, events = [], inputs = []) {
      if (this.descriptor.name !== 'Sends CC') for (const e of events) got.push(e.type);
      return process.call(this, events, inputs);
    });
    try {
      const w = made();
      w.send({ type: 'load', module, after: [{ module: new Uint8Array(readFileSync(SYNTH)) }] });
      await w.next('loaded');
      w.send({ type: 'events', events: [{ time: 0, type: 'midi', data: [0xb0, 1, 100] }, { time: 0, type: 'on', key: 60, velocity: 0.9 }] });
      await w.settle();
      expect(peak(w.blocks(40))).toBeGreaterThan(0.01);
      expect(got).toContain('on');
      expect(got).not.toContain('midi');
      w.close();
    } finally {
      spy.mockRestore();
    }
  });
});

describe.skipIf(!existsSync(SYNTH) || !existsSync(GAIN))('the worklet: a chain — a note effect, an instrument, an effect', () => {
  /** clack's gain: its one parameter, Volume (id 1, 0..1, 1 at first). */
  const volume = (w: ReturnType<typeof made>, value: number) => ({ type: 'events' as const, key: w.key(2), events: [{ time: 0, type: 'param' as const, id: 1, value }] });
  const chain = async () => {
    const { module } = await bundleOf(new Uint8Array(readFileSync(THIRD)));
    const w = made();
    w.send({ type: 'load', module, after: [{ module: new Uint8Array(readFileSync(SYNTH)) }, { module: new Uint8Array(readFileSync(GAIN)) }] });
    return w;
  };

  it('notes to the instrument, its sound through the effect, in one block: what sounds is the effect’s — said loaded with both names', async () => {
    const w = await chain();
    expect(await w.next('loaded')).toMatchObject({ name: 'Up a Third', after: [{ name: 'Clack PolySynth Example', page: null }, { name: 'Clack Gain Example', page: null }] });
    expect(peak(w.blocks(4))).toBe(0);
    w.send({ type: 'events', events: [{ time: 0, type: 'on', key: 60, velocity: 0.9 }] });
    await w.settle();
    const loud = peak(w.blocks(40));
    expect(loud).toBeGreaterThan(0.01);
    // (the effect is in the path: its volume, sent to its place, silences what the instrument plays — and lets it back)
    w.send(volume(w, 0));
    await w.settle();
    w.blocks(20);
    expect(peak(w.blocks(20))).toBeLessThan(loud / 100);
    w.send(volume(w, 1));
    await w.settle();
    w.blocks(20);
    expect(peak(w.blocks(20))).toBeGreaterThan(0.01);
    expect(w.heard.some((m) => m.type === 'failed' || m.type === 'stopped' || m.type === 'refused')).toBe(false);
    w.close();
  });

  it('a plugin swapped in the middle is linked both ways: one that passes nothing on is refused, the chain plays on; one that does plays', async () => {
    const w = await chain();
    await w.next('loaded');
    w.send({ type: 'events', events: [{ time: 0, type: 'on', key: 60, velocity: 0.9 }] });
    await w.settle();
    expect(peak(w.blocks(20))).toBeGreaterThan(0.01);
    w.heard.length = 0;
    // (the gain in the instrument's place: it takes none of the note effect's notes)
    w.send({ type: 'swap', key: w.key(1), module: new Uint8Array(readFileSync(GAIN)) });
    expect(((await w.next('refused')) as { error: string }).error).toMatch(/takes no notes \(no note input port\) — it cannot play "Up a Third"'s/);
    expect(peak(w.blocks(20))).toBeGreaterThan(0.01);
    // (a note effect there: it takes the notes before it — and passes the gain after it nothing)
    const { module } = await bundleOf(new Uint8Array(readFileSync(THIRD)));
    w.heard.length = 0;
    w.send({ type: 'swap', key: w.key(1), module });
    expect(((await w.next('refused')) as { error: string }).error).toMatch(/"Clack Gain Example" takes no notes \(no note input port\) — it cannot play "Up a Third"'s/);
    expect(peak(w.blocks(20))).toBeGreaterThan(0.01);
    // (another synth there: linked to the note effect before it and the gain after it)
    w.send({ type: 'swap', key: w.key(1), module: new Uint8Array(readFileSync(SYNTH)) });
    expect(await w.next('loaded')).toMatchObject({ after: [{ name: 'Clack PolySynth Example', page: null }, { name: 'Clack Gain Example', page: null }] });
    w.send({ type: 'events', events: [{ time: 0, type: 'off', key: 60, velocity: 0 }] });
    await w.settle();
    w.blocks(2);
    w.send({ type: 'events', events: [{ time: 0, type: 'on', key: 60, velocity: 0.9 }] });
    await w.settle();
    expect(peak(w.blocks(20))).toBeGreaterThan(0.01);
    w.close();
  });

  it('events for a key the chain has not, a swap of it: refused and said — the chain plays on', async () => {
    const w = await chain();
    await w.next('loaded');
    w.heard.length = 0;
    w.send({ type: 'events', key: 99, events: [{ time: 0, type: 'on', key: 60, velocity: 0.9 }] });
    w.send({ type: 'swap', key: 98, module: new Uint8Array(readFileSync(GAIN)) });
    // (the first is not swapped: it is loaded)
    w.send({ type: 'swap', key: w.key(0), module: new Uint8Array(readFileSync(GAIN)) });
    await w.settle();
    expect(w.heard.map((m) => (m as { error?: string }).error)).toEqual([
      'no plugin with key 99 in the chain',
      'no plugin with key 98 after the first in the chain',
      `no plugin with key ${w.key(0)} after the first in the chain`,
    ]);
    w.send({ type: 'events', events: [{ time: 0, type: 'on', key: 60, velocity: 0.9 }] });
    await w.settle();
    expect(peak(w.blocks(20))).toBeGreaterThan(0.01);
    w.close();
  });
});

describe.skipIf(!existsSync(SYNTH) || !existsSync(GAIN))('the worklet: a plugin added at the chain’s end, one taken out', () => {
  it('an effect added after the instrument plays what it plays — taken out again, the instrument sounds as it was; a cut that leaves one hearing nothing is refused', async () => {
    const { module } = await bundleOf(new Uint8Array(readFileSync(THIRD)));
    const w = made();
    w.send({ type: 'load', module, after: [{ module: new Uint8Array(readFileSync(SYNTH)) }] });
    await w.next('loaded');
    w.send({ type: 'events', events: [{ time: 0, type: 'on', key: 60, velocity: 0.9 }] });
    await w.settle();
    expect(peak(w.blocks(20))).toBeGreaterThan(0.01);
    w.heard.length = 0;
    w.send({ type: 'swap', module: new Uint8Array(readFileSync(GAIN)) });
    expect(await w.next('loaded')).toMatchObject({ after: [{ name: 'Clack PolySynth Example', page: null }, { name: 'Clack Gain Example', page: null }] });
    // (the gain is in the path: its volume at its place silences the synth)
    w.send({ type: 'events', key: w.key(2), events: [{ time: 0, type: 'param', id: 1, value: 0 }] });
    await w.settle();
    w.blocks(20);
    expect(peak(w.blocks(20))).toBeLessThan(1e-4);
    // (the instrument taken out: the note effect would pass the gain nothing — refused, all of it stays)
    w.heard.length = 0;
    const gain = w.key(2);
    w.send({ type: 'remove', key: w.key(1) });
    expect(((await w.next('refused')) as { error: string }).error).toMatch(/"Clack Gain Example" takes no notes \(no note input port\) — it cannot play "Up a Third"'s/);
    // (the gain taken out: the synth sounds again, as it was)
    w.heard.length = 0;
    w.send({ type: 'remove', key: gain });
    expect(await w.next('loaded')).toMatchObject({ after: [{ name: 'Clack PolySynth Example', page: null }] });
    w.blocks(2);
    expect(peak(w.blocks(20))).toBeGreaterThan(0.01);
    w.heard.length = 0;
    w.send({ type: 'remove', key: gain });
    await w.settle();
    expect(w.heard).toMatchObject([{ type: 'refused', to: 'remove', error: `no plugin with key ${gain} after the first in the chain` }]);
    w.close();
  });
});

describe.skipIf(!existsSync(SYNTH))('the worklet: the pages of a chain', () => {
  it("a page of a plugin after the first: its messages reach that plugin, its answers come back with its key; loaded says each one's key and page", async () => {
    const { module } = await bundleOf(new Uint8Array(readFileSync(THIRD)));
    const w = made();
    // (two note effects, then the synth: the second's page is at place 1)
    w.send({ type: 'load', module, after: [{ module }, { module: new Uint8Array(readFileSync(SYNTH)) }] });
    const l = (await w.next('loaded')) as WorkletLoaded;
    expect(l.page).toMatchObject({ uri: expect.stringMatching(/index\.html$/) });
    expect(l.after).toEqual([
      { key: w.key(1), name: 'Up a Third', page: l.page, from: w.key(0), port: -1 },
      { key: w.key(2), name: 'Clack PolySynth Example', page: null, from: w.key(1), port: -1 },
    ]);
    expect(new Set([l.key, ...l.after.map((a) => a.key)]).size).toBe(3);
    w.heard.length = 0;
    // (the page asks — FaustWave's page protocol: one byte 0 — and the plugin answers its state)
    w.send({ type: 'fromPage', key: w.key(1), bytes: new Uint8Array([0]).buffer });
    await w.next('toPage');
    expect(w.heard.filter((m) => m.type === 'toPage').map((m) => (m as { key: number }).key)).toEqual([w.key(1)]);
    w.heard.length = 0;
    w.send({ type: 'fromPage', bytes: new Uint8Array([0]).buffer });
    await w.next('toPage');
    expect(w.heard.filter((m) => m.type === 'toPage').map((m) => (m as { key: number }).key)).toEqual([w.key(0)]);
    w.close();
  });
});

describe.skipIf(!existsSync(SYNTH))('the worklet: what a cut in the chain leaves', () => {
  /** Up a Third twice, then the synth: key 60 given the second one sounds 64 in the synth. */
  async function sounding(w: ReturnType<typeof made>) {
    const { module } = await bundleOf(new Uint8Array(readFileSync(THIRD)));
    w.send({ type: 'load', module, after: [{ module }, { module: new Uint8Array(readFileSync(SYNTH)) }] });
    await w.next('loaded');
    w.heard.length = 0;
    w.send({ type: 'events', key: w.key(1), events: [{ time: 0, type: 'on', key: 60, velocity: 0.9 }] });
    await w.settle();
    expect(peak(w.blocks(8))).toBeGreaterThan(0.01);
    return module;
  }

  it('a note effect taken out while its note sounds: the instrument after it is told every note off — it rings no more', async () => {
    const w = made();
    await sounding(w);
    w.send({ type: 'remove', key: w.key(1) });
    await w.next('loaded');
    w.blocks(400);
    expect(peak(w.blocks(8))).toBe(0);
    w.close();
  });

  it('a note effect taken out before another: every one after it ends its notes — the instrument at the end rings no more', async () => {
    const { module } = await bundleOf(new Uint8Array(readFileSync(THIRD)));
    const w = made();
    w.send({ type: 'load', module, after: [{ module }, { module }, { module: new Uint8Array(readFileSync(SYNTH)) }] });
    await w.next('loaded');
    // (key 60 given the third one: the synth sounds 64)
    w.send({ type: 'events', key: w.key(2), events: [{ time: 0, type: 'on', key: 60, velocity: 0.9 }] });
    await w.settle();
    expect(peak(w.blocks(8))).toBeGreaterThan(0.01);
    // (its answer, not the load's)
    w.heard.length = 0;
    w.send({ type: 'remove', key: w.key(1) });
    await w.next('loaded');
    w.blocks(400);
    expect(peak(w.blocks(8))).toBe(0);
    w.close();
  });

  it('a note effect swapped for another while its note sounds: the same — the instrument rings no more', async () => {
    const w = made();
    const module = await sounding(w);
    w.send({ type: 'swap', key: w.key(1), module });
    await w.next('loaded');
    w.blocks(400);
    expect(peak(w.blocks(8))).toBe(0);
    w.close();
  });
});

describe.skipIf(!existsSync(SYNTH))("the worklet: a page's message no plugin there takes", () => {
  it('a key the chain has not, a plugin without a page: refused, said with what it answers — the chain plays on', async () => {
    const w = made();
    w.send({ type: 'load', module: new Uint8Array(readFileSync(SYNTH)) });
    await w.next('loaded');
    w.heard.length = 0;
    w.send({ type: 'fromPage', key: 99, bytes: new Uint8Array([0]).buffer });
    w.send({ type: 'fromPage', bytes: new Uint8Array([0]).buffer });
    await w.settle();
    expect(w.heard).toEqual([
      { type: 'refused', to: 'fromPage', error: 'no plugin with key 99 in the chain' },
      { type: 'refused', to: 'fromPage', error: '"Clack PolySynth Example" has no page (clap.webview/3)' },
    ]);
    w.send({ type: 'events', events: [{ time: 0, type: 'on', key: 60, velocity: 0.9 }] });
    await w.settle();
    expect(peak(w.blocks(8))).toBeGreaterThan(0.01);
    w.close();
  });
});

describe.skipIf(!existsSync(SYNTH) || !existsSync(GAIN))('the worklet: what keeps its answers and its plugins apart', () => {
  it("a plugin that will not start processing (plugin.h; clap-validator fails it) is refused at a swap — the chain plays on — and fails a load", async () => {
    const w = made();
    w.send({ type: 'load', module: new Uint8Array(readFileSync(SYNTH)) });
    await w.next('loaded');
    w.send({ type: 'events', events: [{ time: 0, type: 'on', key: 60, velocity: 0.9 }] });
    await w.settle();
    expect(peak(w.blocks(20))).toBeGreaterThan(0.01);
    w.heard.length = 0;
    const start = vi.spyOn(ClapHost.prototype, 'startProcessing').mockReturnValueOnce(false);
    w.send({ type: 'swap', module: new Uint8Array(readFileSync(GAIN)) });
    expect(((await w.next('refused')) as { error: string }).error).toBe('"Clack Gain Example" did not start processing (start_processing returned false)');
    start.mockRestore();
    expect(peak(w.blocks(20))).toBeGreaterThan(0.01);
    expect(w.heard.some((m) => m.type === 'stopped' || m.type === 'loaded')).toBe(false);
    w.heard.length = 0;
    vi.spyOn(ClapHost.prototype, 'startProcessing').mockReturnValueOnce(false);
    w.send({ type: 'load', module: new Uint8Array(readFileSync(SYNTH)) });
    expect(((await w.next('failed')) as { error: string }).error).toMatch(/did not start processing/);
    vi.restoreAllMocks();
    w.close();
  });

  it('a transport off its range — no tempo, none above 0 — is refused; the one before plays on, and its beat with it', async () => {
    const w = made();
    w.send({ type: 'load', module: new Uint8Array(readFileSync(SYNTH)) });
    await w.next('loaded');
    w.send({ type: 'transport', playing: true, bpm: 120 });
    w.send({ type: 'transport', playing: true, bpm: Number.NaN });
    w.send({ type: 'transport', playing: true, bpm: 0 });
    w.send({ type: 'transport', playing: 'yes', bpm: 120 } as never);
    await w.settle();
    expect(w.heard.filter((m) => m.type === 'refused').map((m) => (m as { to: string }).to)).toEqual(['transport', 'transport', 'transport']);
    w.blocks(20);
    w.send({ type: 'events', events: [{ time: 0, type: 'on', key: 60, velocity: 0.9 }] });
    await w.settle();
    expect(peak(w.blocks(20))).toBeGreaterThan(0.01);
    expect(w.heard.some((m) => m.type === 'stopped')).toBe(false);
    w.close();
  });

  it('a message for a plugin taken out is refused — it reaches no other one, though another stands in its place now', async () => {
    const w = made();
    // (the synth, then two gains)
    w.send({ type: 'load', module: new Uint8Array(readFileSync(SYNTH)), after: [{ module: new Uint8Array(readFileSync(GAIN)) }, { module: new Uint8Array(readFileSync(GAIN)) }] });
    await w.next('loaded');
    const first = w.key(1);
    w.send({ type: 'events', events: [{ time: 0, type: 'on', key: 60, velocity: 0.9 }] });
    await w.settle();
    expect(peak(w.blocks(20))).toBeGreaterThan(0.01);
    w.heard.length = 0;
    // (the first gain goes; its volume, sent after, would silence the second one — standing at its place now)
    w.send({ type: 'remove', key: first });
    w.send({ type: 'events', key: first, events: [{ time: 0, type: 'param', id: 1, value: 0 }] });
    await w.settle();
    expect(w.heard.map((m) => m.type)).toEqual(['loaded', 'refused']);
    w.blocks(20);
    expect(peak(w.blocks(20))).toBeGreaterThan(0.01);
    w.close();
  });

  it("a chain that stopped while playing answers no request: the next load's answer is its own", async () => {
    const w = made();
    w.send({ type: 'load', module: new Uint8Array(readFileSync(SYNTH)) });
    await w.next('loaded');
    w.heard.length = 0;
    // (a block fails — then a load asked: it hears its own loaded, the stop said apart)
    w.send({ type: 'events', events: [{ time: 0, type: 'raw', bytes: new Uint8Array(500) }] });
    await w.settle();
    w.blocks(1);
    w.send({ type: 'load', id: 7, module: new Uint8Array(readFileSync(SYNTH)) });
    await w.next('loaded');
    expect(w.heard.map((m) => [m.type, (m as { id?: number }).id])).toEqual([['stopped', undefined], ['loaded', 7]]);
    w.close();
  });

  it('events with nothing loaded are refused — not kept for a chain to come', async () => {
    const w = made();
    w.send({ type: 'events', events: [{ time: 0, type: 'on', key: 60, velocity: 0.9 }] });
    await w.settle();
    expect(w.heard).toEqual([{ type: 'refused', to: 'events', error: 'no plugin loaded' }]);
    w.close();
  });
});

describe.skipIf(!existsSync(SYNTH) || !existsSync(TWO))('the worklet: branches — a note effect\'s ports, each its own instrument', () => {
  const on = (key: number) => ({ type: 'events' as const, events: [{ time: 0, type: 'on' as const, key, velocity: 0.9 }] });
  /** The two parts loaded, a branch each of `ports` (each the synth); then `keys` played into it — its blocks. */
  const played = async (ports: number[], keys: number[]) => {
    const { module } = await bundleOf(new Uint8Array(readFileSync(TWO)));
    const w = made();
    w.send({ type: 'load', module, branches: ports.map((port) => ({ port, plugins: [{ module: new Uint8Array(readFileSync(SYNTH)) }] })) });
    const l = (await w.next('loaded')) as WorkletLoaded;
    for (const k of keys) w.send(on(k));
    await w.settle();
    const bs = w.blocks(8);
    w.close();
    return { l, bs };
  };

  it("each branch hears its port's notes alone: the part on the second port sounds through its branch, the first's not — loaded says what each hears", async () => {
    const first = await played([1], [60]);
    expect(first.l.after).toEqual([{ key: expect.any(Number), name: 'Clack PolySynth Example', page: null, from: first.l.key, port: 1 }]);
    expect(peak(first.bs)).toBe(0);
    expect(peak((await played([1], [62])).bs)).toBeGreaterThan(0.01);
    expect(peak((await played([0], [60])).bs)).toBeGreaterThan(0.01);
    expect(peak((await played([0], [62])).bs)).toBe(0);
  });

  it('what sounds is the ends of the branches together: both parts at once, the sum of each alone', async () => {
    const one = (await played([0, 1], [60])).bs;
    const two = (await played([0, 1], [62])).bs;
    const both = (await played([0, 1], [60, 62])).bs;
    expect(peak(one)).toBeGreaterThan(0.01);
    expect(peak(two)).toBeGreaterThan(0.01);
    const off = Math.max(...both.map((b, i) => Math.max(...b.map((v, j) => Math.abs(v - one[i][j] - two[i][j])))));
    expect(off).toBeLessThan(1e-6);
  });

  it("a branch's instrument swapped plays its port's notes; taken out, its branch is gone — the other plays on", async () => {
    const { module } = await bundleOf(new Uint8Array(readFileSync(TWO)));
    const w = made();
    const synth = () => ({ module: new Uint8Array(readFileSync(SYNTH)) });
    w.send({ type: 'load', module, branches: [{ port: 0, plugins: [synth()] }, { port: 1, plugins: [synth()] }] });
    await w.next('loaded');
    w.heard.length = 0;
    w.send({ type: 'swap', key: w.key(2), ...synth() });
    const swapped = (await w.next('loaded')) as WorkletLoaded;
    expect(swapped.after.map((a) => [a.from, a.port])).toEqual([[swapped.key, 0], [swapped.key, 1]]);
    w.send(on(62));
    await w.settle();
    expect(peak(w.blocks(8))).toBeGreaterThan(0.01);
    w.heard.length = 0;
    w.send({ type: 'remove', key: w.key(2) });
    const cut = (await w.next('loaded')) as WorkletLoaded;
    expect(cut.after.map((a) => a.port)).toEqual([0]);
    w.send(on(60));
    await w.settle();
    expect(peak(w.blocks(8))).toBeGreaterThan(0.01);
    w.close();
  });

  it('refused: a branch of a port the plugin has not, a port twice, a chain both after and in branches — and a plugin added with no key to a chain of branches (it has no one end)', async () => {
    const { module } = await bundleOf(new Uint8Array(readFileSync(TWO)));
    const synth = () => ({ module: new Uint8Array(readFileSync(SYNTH)) });
    const failed = async (m: Sent) => {
      const w = made();
      w.send(m);
      const r = await w.next('failed');
      w.close();
      return (r as { error: string }).error;
    };
    expect(await failed({ type: 'load', module, branches: [{ port: 2, plugins: [synth()] }] })).toMatch(/no note output port 2 — it has 2/);
    expect(await failed({ type: 'load', module, branches: [{ port: 1, plugins: [synth()] }, { port: 1, plugins: [synth()] }] })).toMatch(/a note output port each — not 1/);
    expect(await failed({ type: 'load', module, after: [synth()], branches: [{ port: 1, plugins: [synth()] }] })).toMatch(/not both/);
    const w = made();
    w.send({ type: 'load', module, branches: [{ port: 0, plugins: [synth()] }] });
    await w.next('loaded');
    w.send({ type: 'swap', ...synth() });
    expect(await w.next('refused')).toMatchObject({ to: 'swap', error: expect.stringMatching(/no one end/) });
    w.close();
  });
});
