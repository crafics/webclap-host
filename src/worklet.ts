/*
 * Copyright (c) 2026 Mani Weber
 * SPDX-License-Identifier: MIT
 */
/**
 * One plugin played in an AudioWorklet: the module (`@faustwave/webclap-host/worklet`) registers the processor
 * `webclap-host`. The main thread loads a plugin into it, sends events, the transport and its page's messages, and hears
 * what it says (`WorkletMessage`, `WorkletReply`). A block of the worklet is a block of the plugin; the transport's beat
 * is counted here, block by block in samples. Its first audio input is the plugin's input (a mono source feeds every
 * channel), its first output the plugin's output. The page's messages reach the plugin between two blocks, what it sends
 * its page goes out after each — as a WebCLAP host carries them (clap.webview/3, bytes both ways). An instrument loaded
 * after it plays the notes it sends (a note effect's, sentNotes) in the same block, and is what sounds; the main thread's
 * events, the transport and the page are the first plugin's, the transport the instrument's too.
 */
import { ClapHost, inBlock, type ClapEvent } from './host.js';
import { dialectOf, inDialect } from './notes.js';
import type { WorkletLoaded, WorkletMessage, WorkletReply } from './workletMessages.js';

declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, ctor: unknown): void;

/** The render quantum: a block of the worklet is one of the plugin's. */
const BLOCK = 128;

class WebClapHostProcessor extends AudioWorkletProcessor {
  private host: ClapHost | null = null;
  /** The instrument after it, playing its notes — what sounds then — and the dialect its first note port takes. */
  private instrument: ClapHost | null = null;
  private dialect: 'clap' | 'midi' = 'clap';
  private events: ClapEvent[] = [];
  private playing = false;
  private bpm = 120;
  /** Where the song is, in quarter notes — moved on by each block played. */
  private beat = 0;

  constructor() {
    super();
    this.port.onmessage = (e: MessageEvent<WorkletMessage>) => this.heard(e.data);
  }

  private tell(m: WorkletReply, transfer: Transferable[] = []): void {
    this.port.postMessage(m, transfer);
  }

  private heard(m: WorkletMessage): void {
    if (m.type === 'load') {
      this.drop();
      try {
        const host = ClapHost.of(new WebAssembly.Module(m.module), m.pluginId);
        // (its own from here: one that fails to start is destroyed with the rest)
        this.host = host;
        host.activate(sampleRate, BLOCK);
        host.startProcessing();
        this.beat = 0;
        // (its page's window is the main thread's: a size the plugin asks for is taken and said there)
        host.onResize = (width, height) => {
          this.tell({ type: 'resize', width, height });
          return true;
        };
        if (m.instrument) {
          // (a chain only where notes can pass: refused at load, not a silence found while playing — sentNotes reads
          // CLAP's note events, so the first plugin's note output port is of CLAP's dialect (note-ports.h))
          const out = host.noteOutPorts[0];
          if (!out) throw new Error(`"${host.descriptor.name}" sends no notes (no note output port) — an instrument after it would hear none`);
          if (dialectOf(out) !== 'clap') throw new Error(`"${host.descriptor.name}" sends its notes as MIDI — this host passes CLAP's note events on`);
          const instrument = ClapHost.of(new WebAssembly.Module(m.instrument.module), m.instrument.pluginId);
          this.instrument = instrument;
          const port = instrument.notePorts[0];
          if (!port) throw new Error(`"${instrument.descriptor.name}" takes no notes (no note input port) — it cannot play "${host.descriptor.name}"'s`);
          const dialect = dialectOf(port);
          if (!dialect) throw new Error(`"${instrument.descriptor.name}" takes notes neither as CLAP's nor as MIDI — it cannot play "${host.descriptor.name}"'s`);
          this.dialect = dialect;
          instrument.activate(sampleRate, BLOCK);
          instrument.startProcessing();
        }
        this.tell({
          type: 'loaded',
          name: host.descriptor.name,
          notes: host.notes,
          audioIn: host.audioIn,
          audioOut: host.audioOut,
          page: pageOf(host),
          ...(this.instrument ? { instrument: this.instrument.descriptor.name } : {}),
        });
      } catch (err) {
        // (a chain that cannot be is none: the plugin goes with it)
        this.drop();
        this.tell({ type: 'failed', error: messageOf(err) });
      }
    } else if (m.type === 'events') {
      // (refused here, before a block: a wrong event of the caller's is not the plugin failing)
      const events = m.events.map((e) => ({ ...e, time: 0 }));
      try {
        inBlock(events, BLOCK);
      } catch (err) {
        this.tell({ type: 'refused', error: messageOf(err) });
        return;
      }
      this.events.push(...events);
    } else if (m.type === 'transport') {
      if (m.playing && !this.playing) this.beat = 0;
      this.playing = m.playing;
      this.bpm = m.bpm;
    } else if (m.type === 'fromPage') {
      // (between two blocks, as every call of the plugin's main thread here — its answer goes to the page at once)
      this.host?.fromPage(new Uint8Array(m.bytes));
      this.tellPage();
    } else if (m.type === 'stop') {
      this.drop();
    }
  }

  /** The plugin goes, the instrument after it too (one that failed may fail its destroy too: it is gone all the same). */
  private drop(): void {
    for (const h of [this.host, this.instrument]) {
      try {
        h?.destroy();
      } catch {
        // (gone all the same)
      }
    }
    this.host = null;
    this.instrument = null;
    this.events = [];
  }

  /** What the plugin sent its page since (clap.webview/3 send), each message's bytes handed over. */
  private tellPage(): void {
    const sent = this.host?.toPage;
    while (sent?.length) {
      const bytes = sent.shift()!.slice().buffer;
      this.tell({ type: 'toPage', bytes }, [bytes]);
    }
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const host = this.host;
    const out = outputs[0];
    if (!host || !out) return true;
    const given = inputs[0] ?? [];
    // (an input not connected is silence; a mono source feeds every channel the plugin takes)
    const ins = Array.from({ length: host.audioIn }, (_, c) => given[c] ?? given[0] ?? new Float32Array(BLOCK));
    const events = this.events;
    this.events = [];
    try {
      host.setTransport(this.playing, this.bpm, this.beat);
      this.instrument?.setTransport(this.playing, this.bpm, this.beat);
      if (this.playing) this.beat += (BLOCK * this.bpm) / (60 * sampleRate);
      let played = host.process(events, ins);
      // (its notes, this block's, to the instrument after it — on its first note port, in its dialect — which sounds)
      if (this.instrument) played = this.instrument.process(inDialect(host.sentNotes().map((n) => ({ ...n, port: 0 })), this.dialect));
      for (let c = 0; c < out.length; c++) out[c].set(played[c] ?? played[0] ?? new Float32Array(BLOCK));
      this.tellPage();
    } catch (err) {
      // (a plugin that fails is gone — the main thread hears why, the audio thread goes on)
      this.drop();
      this.tell({ type: 'failed', error: messageOf(err) });
    }
    return true;
  }
}

/** The plugin's page, when it offers one — a page it cannot say is none. */
function pageOf(host: ClapHost): WorkletLoaded['page'] {
  if (!host.page) return null;
  try {
    return { uri: host.pageUri(), ...host.pageSize() };
  } catch {
    return null;
  }
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

registerProcessor('webclap-host', WebClapHostProcessor);
