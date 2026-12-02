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

describe.skipIf(!existsSync(SIGNALSMITH))('conformance on a plugin that imports its memory', () => {
  it("reads the memory's limits from the bytes and runs the tests", async () => {
    const { bundleOf } = await import('../src/bundle.js');
    const { conformance } = await import('../src/conformance.js');
    const results = await conformance((await bundleOf(new Uint8Array(readFileSync(SIGNALSMITH)))).module, { only: ['descriptor-consistency', 'process-audio-basic-out-of-place'] });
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
