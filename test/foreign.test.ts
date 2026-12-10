// WCLAPs from other toolchains through this host — what the WebCLAP README ("Technical description") and CLAP's plugin
// lifecycle (plugin.h) ask of a host, measured on plugins that are not ours. The ones whose licence allows it are kept in
// test/plugins (each with its licence); the others are read from a folder of your own, FW_WCLAP_CORPUS — without it
// those are skipped.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ClapHost } from '../src/host.js';

const CORPUS = process.env.FW_WCLAP_CORPUS ?? '';
/** The plugins kept in this repository, each folder with its licence (test/plugins/README.md). */
const HERE = path.join(import.meta.dirname, 'plugins');

/** Each plugin, where it came from, and what it is: an instrument plays a note, an effect is fed noise. */
const PLUGINS = [
  { name: 'Simple Sine (openDAW Commons, CC0; Emscripten)', file: 'simple-sine/simple-sine.wclap', kind: 'instrument' },
  { name: 'clack gain (MIT/Apache; Rust)', file: 'clack/clack_plugin_gain.wasm', here: true, kind: 'effect' },
  { name: 'clack polysynth (MIT/Apache; Rust)', file: 'clack/clack_plugin_polysynth.wasm', here: true, kind: 'instrument' },
  { name: 'Signalsmith basics (MIT; wasi-sdk)', file: 'signalsmith-basics/basics.wclap.tar.gz', here: true, kind: 'effect' },
  { name: 'signalsmith-clap-cpp: example-synth (BSL-1.0; wasi-sdk)', file: 'signalsmith-clap-cpp/example-plugins.wclap.tar.gz', here: true, kind: 'instrument', id: 'uk.co.signalsmith-audio.plugins.example-synth' },
  { name: 'signalsmith-clap-cpp: example-audio-plugin (BSL-1.0; wasi-sdk)', file: 'signalsmith-clap-cpp/example-plugins.wclap.tar.gz', here: true, kind: 'effect', id: 'uk.co.signalsmith-audio.plugins.example-audio-plugin' },
  { name: 'Signalsmith basics: reverb (MIT; wasi-sdk)', file: 'signalsmith-basics/basics.wclap.tar.gz', here: true, kind: 'effect', id: 'uk.co.signalsmith.basics.reverb' },
  // (AssemblyScript: its clap_entry is 0 until _initialize has run - the entry is read after it)
  { name: 'as-clap example: gain (BSL-1.0; AssemblyScript)', file: 'as-clap/example.wclap.wasm', here: true, kind: 'effect', id: 'com.example.clap.plugins.gain' },
  { name: 'as-clap example: synth (BSL-1.0; AssemblyScript)', file: 'as-clap/example.wclap.wasm', here: true, kind: 'instrument', id: 'com.example.clap.plugins.synth' },
] as { name: string; file: string; here?: boolean; kind: 'instrument' | 'effect'; id?: string }[];

/**
 * KNOWN RED, measured 26.11. with the host as it was (P1): the step where each plugin fails and why. Pinned, so each
 * fix shows here (the entry becomes 'plays') and nothing else breaks unseen. P3 empties this list. (Gone: clack's
 * "free is not a function" - free is optional since P3 step 2; Simple Sine's state crash - a state is asked only of a
 * plugin that has one since step 3; Signalsmith's imports - WASI and imported shared memory since step 4.)
 */
const KNOWN: Record<string, string> = {
};

const FRAMES = 128;

/** The lifecycle as plugin.h orders it: load, activate, start, process, stop, deactivate, destroy — the first step
 *  that throws, or 'plays' when a second of it sounds, every sample finite. */
async function play(file: string, kind: 'instrument' | 'effect', id?: string): Promise<string> {
  let step = 'load';
  try {
    const bytes = new Uint8Array(readFileSync(file));
    const host = file.endsWith('.tar.gz') ? await ClapHost.loadBundle(bytes, id) : await ClapHost.load(bytes, id);
    step = 'activate';
    host.activate(48000, FRAMES, 120);
    step = 'start';
    if (!host.startProcessing()) return 'start: start_processing returned false';
    step = 'process';
    let peak = 0;
    for (let b = 0; b < 375; b++) {
      const events = kind === 'instrument' && b === 0 ? [{ time: 0, type: 'on' as const, key: 60, velocity: 0.8, channel: 0 }] : [];
      const inputs = kind === 'effect' ? Array.from({ length: host.audioIn }, () => Float32Array.from({ length: FRAMES }, () => Math.random() * 0.5 - 0.25)) : [];
      for (const out of host.process(events, inputs)) {
        for (const v of out) {
          if (!Number.isFinite(v)) return `process: a non-finite sample in block ${b}`;
          peak = Math.max(peak, Math.abs(v));
        }
      }
    }
    if (peak === 0) return 'process: silent';
    step = 'state';
    host.saveState();
    step = 'stop';
    host.stopProcessing();
    step = 'deactivate';
    host.deactivate();
    step = 'destroy';
    host.destroy();
    return 'plays';
  } catch (e) {
    return `${step}: ${e instanceof Error ? e.message : String(e)}`;
  }
}

describe('T5: WCLAPs of other toolchains through this host', () => {
  for (const p of PLUGINS) {
    it.skipIf(!p.here && !(CORPUS && existsSync(CORPUS)))(p.name, async () => {
      const file = path.join(p.here ? HERE : CORPUS, p.file);
      expect(existsSync(file), `${file} (FW_WCLAP_CORPUS)`).toBe(true);
      expect(await play(file, p.kind, p.id)).toBe(KNOWN[p.name] ?? 'plays');
    });
  }
});
