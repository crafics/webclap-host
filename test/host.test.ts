// What the host offers a plugin (host.h, ext/*.h at CLAP 1.2.10): every field of clap_host set, every host extension
// it names with no NULL function, the answers a one-thread host gives. Read the way a plugin reads them - through the
// plugin's own memory and the function table - on a plugin of another toolchain (clack gain, test/plugins).
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ClapHost } from '../src/host.js';

const GAIN = path.join(import.meta.dirname, 'plugins/clack/clack_plugin_gain.wasm');

describe.skipIf(!existsSync(GAIN))('the host a plugin sees', () => {
  it('clap_host: its version, its texts, every function', async () => {
    const h: any = await ClapHost.load(new Uint8Array(readFileSync(GAIN)));
    const d = h.view();
    expect([0, 4, 8].map((o) => d.getUint32(h.host + o, true))).toEqual([1, 2, 10]);
    expect([16, 20, 24, 28].map((o) => h.cstr(d.getUint32(h.host + o, true)))).toEqual([ClapHost.NAME, ClapHost.VENDOR, ClapHost.URL, ClapHost.VERSION]);
    for (const o of [32, 36, 40, 44]) expect(d.getUint32(h.host + o, true), `clap_host + ${o}`).not.toBe(0);
  });

  it('every host extension it names, none of its functions NULL; an unknown one NULL', async () => {
    const h: any = await ClapHost.load(new Uint8Array(readFileSync(GAIN)));
    const ext = (id: string) => h.fn(h.u32(h.host + 32))(h.host, h.text(id));
    const sizes: Record<string, number> = { 'clap.params': 3, 'clap.log': 1, 'clap.webview/3': 1, 'clap.state': 1, 'clap.latency': 1, 'clap.tail': 1, 'clap.audio-ports': 2, 'clap.note-ports': 2, 'clap.thread-check': 2, 'clap.gui': 5 };
    for (const [id, n] of Object.entries(sizes)) {
      const at = ext(id);
      expect(at, id).not.toBe(0);
      for (let i = 0; i < n; i++) expect(h.u32(at + 4 * i), `${id} function ${i}`).not.toBe(0);
    }
    expect(ext('com.example.nothing')).toBe(0);
  });

  it("thread-check: the main-thread outside the plugin's audio-thread functions, the audio-thread inside", async () => {
    const h: any = await ClapHost.load(new Uint8Array(readFileSync(GAIN)));
    const tc = h.fn(h.u32(h.host + 32))(h.host, h.text('clap.thread-check'));
    const isMain = () => h.fn(h.u32(tc))(h.host);
    const isAudio = () => h.fn(h.u32(tc + 4))(h.host);
    expect([isMain(), isAudio()]).toEqual([1, 0]);
    expect(h.audio(() => [isMain(), isAudio()])).toEqual([0, 1]);
    // note-ports: the dialects this host sends, CLAP notes and MIDI
    const np = h.fn(h.u32(h.host + 32))(h.host, h.text('clap.note-ports'));
    expect(h.fn(h.u32(np))(h.host)).toBe(3);
  });
});

const SIGNALSMITH = path.join(import.meta.dirname, 'plugins/signalsmith-basics/basics.wclap.tar.gz');
describe.skipIf(!existsSync(SIGNALSMITH))('an imported memory', () => {
  it("its limits read from the module's bytes, as the binary declares them; the module's six plugins", async () => {
    const { memoryImportOf } = await import('../src/memoryImport.js');
    const { bundleOf } = await import('../src/bundle.js');
    const bytes = (await bundleOf(new Uint8Array(readFileSync(SIGNALSMITH)))).module;
    expect(memoryImportOf(bytes)).toEqual({ module: 'env', name: 'memory', initial: 2, maximum: 32768, shared: true });
    const h = await ClapHost.load(bytes);
    expect(h.plugins.length).toBe(6);
    expect(h.memoryBytes()).toBeGreaterThan(0);
  });
});

describe.skipIf(!existsSync(SIGNALSMITH))('validate on a plugin that imports its memory', () => {
  it("reads the memory's limits from the bytes and runs the tests", async () => {
    const { bundleOf } = await import('../src/bundle.js');
    const { validate } = await import('../src/validate.js');
    const results = await validate((await bundleOf(new Uint8Array(readFileSync(SIGNALSMITH)))).module, { only: ['descriptor-consistency', 'process-audio-basic-out-of-place'] });
    expect(results.map((r) => [r.test, r.status])).toEqual([['descriptor-consistency', 'passed'], ['process-audio-basic-out-of-place', 'passed']]);
  }, 120_000);
});

describe.skipIf(!existsSync(GAIN))('a block of many events', () => {
  // CLAP sets no limit on a block's events (events.h): a host that has room for some passes on more all the same
  it('3000 param values in one block, and in one flush: each taken, the last one holds', async () => {
    const h = await ClapHost.load(new Uint8Array(readFileSync(GAIN)));
    const p = h.params[0];
    h.activate(48000, 512);
    h.startProcessing();
    const at = (i: number) => p.min + ((p.max - p.min) * (i % 1000)) / 1000;
    const block = Array.from({ length: 3000 }, (_, i) => ({ time: Math.floor(i / 6), type: 'param' as const, id: p.id, value: at(i) }));
    h.process(block, [new Float32Array(512), new Float32Array(512)]);
    expect(h.value(p.id)).toBeCloseTo(at(2999));
    h.stopProcessing();
    h.deactivate();
    const flush = Array.from({ length: 3000 }, (_, i) => ({ time: 0, type: 'param' as const, id: p.id, value: at(i + 7) }));
    h.flush(flush);
    expect(h.value(p.id)).toBeCloseTo(at(3006));
  });
});

describe.skipIf(!existsSync(GAIN))('what the host refuses instead of bending it', () => {
  const load = async () => {
    const h = await ClapHost.load(new Uint8Array(readFileSync(GAIN)));
    return { h, p: h.params[0] };
  };

  it('events off the block, out of time order, of no known type — refused, the block not played', async () => {
    const { h, p } = await load();
    h.activate(48000, 64);
    const param = (time: number) => ({ time, type: 'param' as const, id: p.id, value: p.min });
    for (const time of [-1, 64]) expect(() => h.process([param(time)]), String(time)).toThrow(`an event at frame ${time}, outside the block's 0..63`);
    for (const time of [2.5, NaN]) expect(() => h.process([param(time)]), String(time)).toThrow(`an event at frame ${time} — a frame is a whole number`);
    expect(() => h.render([], 0, 16, [param(16)])).toThrow("outside the block's 0..15");
    expect(() => h.process([param(5), param(4)])).toThrow('an event at frame 4 after one at 5 (events.h: sorted in sample order)');
    expect(() => h.process([{ time: 0, type: 'noteon', key: 60 } as never])).toThrow('an event of type noteon');
    for (const expression of ['loudness', 'toString']) expect(() => h.process([{ time: 0, type: 'expression', expression, value: 1 } as never])).toThrow(`a note expression ${expression}`);
    // (the block with a refused event is not played: the value before it holds)
    const before = h.value(p.id);
    expect(() => h.process([{ time: 0, type: 'param', id: p.id, value: p.max }, param(64)])).toThrow('outside');
    expect(h.value(p.id)).toBe(before);
    h.process([param(0), param(0), param(63)]);
  });

  it("notes as events.h has them: key 0..127 (a note off -1: every one), channel 0..15, velocity 0..1 — else refused", async () => {
    const { h } = await load();
    h.activate(48000, 64);
    const on = (n: object) => ({ time: 0, type: 'on' as const, key: 60, ...n });
    expect(() => h.process([on({ key: 200 })])).toThrow("a note on at key 200 — CLAP's keys are 0..127 (events.h)");
    expect(() => h.process([on({ key: -1 })])).toThrow("a note on at key -1 — CLAP's keys are 0..127");
    expect(() => h.process([on({ key: 60.5 })])).toThrow('at key 60.5');
    expect(() => h.process([on({ velocity: 5 })])).toThrow("a note on at velocity 5 — CLAP's velocity is 0..1 (events.h)");
    expect(() => h.process([on({ channel: 16 })])).toThrow("a note on on channel 16 — CLAP's channels are 0..15");
    h.process([on({ velocity: 0 }), on({ velocity: 1, channel: 15, key: 127 }), { time: 1, type: 'off', key: -1, channel: -1 }, { time: 2, type: 'choke', key: 0 }]);
  });

  it('a preset not as presets() gives them: refused, said so', async () => {
    const { h } = await load();
    for (const p of [{}, { location: 'x' }, { location: { kind: 1, path: 3 }, key: null }, { location: { kind: 1, path: null }, key: 7 }])
      expect(() => h.loadPreset(p as never), JSON.stringify(p)).toThrow("a preset is { location: { kind, path }, key } — one presets() found");
  });

  it('after destroy: nothing more — process, render, flush, the transport, a call of the plugin, destroy again refused', async () => {
    const { h, p } = await load();
    h.activate(48000, 64);
    h.destroy();
    // (refused before anything is written: its memory is given back, another plugin of the module may hold it now)
    const many = Array.from({ length: 300 }, () => ({ time: 0, type: 'param' as const, id: p.id, value: p.min }));
    expect(() => h.process(many, [new Float32Array(64)])).toThrow('process after destroy');
    expect(() => h.render([new Float32Array(64)], 0, 64, many)).toThrow('render after destroy');
    expect(() => h.processChecked(64, many, [], 0)).toThrow('process after destroy');
    expect(() => h.flush(many)).toThrow('flush after destroy');
    expect(() => h.setTransport(true, 120, 0)).toThrow('transport after destroy');
    expect(() => h.value(p.id)).toThrow('a call of the plugin after destroy');
    expect(() => h.activate(48000, 64)).toThrow('after destroy');
    expect(() => h.destroy()).toThrow('destroy after destroy');
  });

  it('a transport before activate: refused (there is no transport yet to write)', async () => {
    const { h } = await load();
    expect(() => h.play(true)).toThrow('transport before activate');
    expect(() => h.setTransport(true, 120, 0)).toThrow('transport before activate');
    expect(() => h.setTransportFull(null)).toThrow('transport before activate');
    h.activate(48000, 64);
    h.setTransport(true, 120, 0);
  });

  it("an input shorter than the block: the rest silence, not the block before's", async () => {
    const { h } = await load();
    h.activate(48000, 64);
    const ones = () => [new Float32Array(64).fill(1), new Float32Array(64).fill(1)];
    expect(h.process([], ones())[0][63]).not.toBe(0);
    const short = [new Float32Array(16).fill(1), new Float32Array(16).fill(1)];
    const [l] = h.process([], short);
    expect(l[15]).not.toBe(0);
    expect([...l.subarray(16)].every((v) => v === 0)).toBe(true);
    // (and a range of a split block, read from its place: an input that ends inside it)
    h.process([], ones());
    const out = [new Float32Array(64), new Float32Array(64)];
    h.render(out, 32, 32, [], [new Float32Array(40).fill(1), new Float32Array(40).fill(1)]);
    expect(out[0][39]).not.toBe(0);
    expect([...out[0].subarray(40)].every((v) => v === 0)).toBe(true);
  });

  it('a value of a param the plugin has not: refused, not the value read before', async () => {
    const { h, p } = await load();
    h.value(p.id);
    expect(() => h.value(0x7fff1234)).toThrow(`no value for param ${0x7fff1234}`);
  });
});

/** A note effect that sends a controller beside its note (test/plugins/faustwave/sends-cc.dsp): CC 1 in, CC 74 out on
 *  channel 2 — of the value it came with. */
const SENDS_CC = path.join(import.meta.dirname, 'plugins/faustwave/sends-cc.wclap.tar.gz');
describe.skipIf(!existsSync(SENDS_CC))('a plugin that sends MIDI beside its notes', () => {
  it('sentNotes gives its MIDI messages as they came, of their port — beside its notes, in its order', async () => {
    const host = await ClapHost.loadBundle(new Uint8Array(readFileSync(SENDS_CC)));
    host.activate(48000, 128);
    host.startProcessing();
    const out = [new Float32Array(128), new Float32Array(128)];
    host.render(out, 0, 128, [{ time: 0, type: 'midi', data: [0xb0, 1, 127] }, { time: 0, type: 'on', key: 60, velocity: 1 }]);
    const sent = host.sentNotes();
    expect(sent).toContainEqual({ time: 127, type: 'midi', data: [0xb1, 74, 127], port: 0 });
    expect(sent.some((n) => n.type === 'on' && n.key === 64)).toBe(true);
    // (nothing changed: nothing sent)
    host.render(out, 0, 128, []);
    expect(host.sentNotes()).toEqual([]);
  });
});
