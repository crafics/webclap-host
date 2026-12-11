/*
 * Copyright (c) 2026 Mani Weber
 * SPDX-License-Identifier: MIT
 */
/**
 * A chain of plugins played in an AudioWorklet: the module (`@faustwave/webclap-host/worklet`) registers the processor
 * `webclap-host`. The main thread loads a plugin into it — and the plugins after it — sends events, the transport and
 * its page's messages, and hears what it says (`WorkletMessage`, `WorkletReply`). A block of the worklet is a block of
 * each plugin of the chain, played one after the other in it: one node, one render quantum, however long the chain. The
 * transport's beat is counted here, block by block in samples; every plugin is given it. The worklet's first audio input
 * is the first plugin's input (a mono source feeds every channel), the last plugin's output its first output. Each
 * plugin passes the next what it sends and the next takes — its notes (sentNotes, in the dialect the next one's first
 * note port takes), its sound, or both. Every plugin of the chain may have a page: its messages reach it between two
 * blocks, what it sends its page goes out after each, each with its plugin's key — as a WebCLAP host carries them
 * (clap.webview/3, bytes both ways).
 */
import { ClapHost, inBlock, type ClapEvent } from './host.js';
import { dialectOf, inDialect } from './notes.js';
import type { ChainPlugin, WorkletMessage, WorkletPage, WorkletReply } from './workletMessages.js';

declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, ctor: unknown): void;

/** The render quantum: a block of the worklet is one of each plugin's. */
const BLOCK = 128;

/** What one plugin of the chain passes the next: its notes (in the dialect the next one takes, null: none), its sound. */
interface Link {
  notes: 'clap' | 'midi' | null;
  sound: boolean;
}

class WebClapHostProcessor extends AudioWorkletProcessor {
  /** The chain: the plugin loaded, then the ones after it — the last one is what sounds. */
  private chain: ClapHost[] = [];
  /** Each plugin's key (keys[i] chain[i]'s): what the main thread names it by, its own while others come and go. */
  private keys: number[] = [];
  private lastKey = 0;
  /** What each passes the next: links[i] from chain[i] to chain[i + 1]. */
  private links: Link[] = [];
  /** The events for the next block, each plugin's. */
  private events: ClapEvent[][] = [];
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

  /** The place of the plugin with `key` in the chain — the first, none given; -1: none has it. */
  private placeOf(key: number | undefined): number {
    return key === undefined ? (this.chain.length ? 0 : -1) : this.keys.indexOf(key);
  }

  private heard(m: WorkletMessage): void {
    if (typeof m !== 'object' || m === null) return;
    if (m.type === 'load') {
      this.drop();
      try {
        this.made(m);
        this.beat = 0;
        for (const p of m.after ?? []) {
          const before = this.chain.at(-1)!;
          // (its own from here: one that fails to link or to start is destroyed with the rest)
          const next = this.made(p);
          this.links.push(linkOf(before, next));
        }
        this.tellLoaded(m.id);
      } catch (err) {
        // (a chain that cannot be is none: what was made of it goes)
        this.drop();
        this.tell({ type: 'failed', id: m.id, error: messageOf(err) });
      }
    } else if (m.type === 'swap') {
      // another plugin in the place of one after the first — the others play on as they are; one that cannot be is
      // refused, the one before plays on (no key: one added at the chain's end)
      const at = m.key === undefined ? this.chain.length : this.placeOf(m.key);
      if (!this.chain.length) return this.tell({ type: 'refused', to: 'swap', id: m.id, error: 'no plugin loaded — load the chain with it' });
      if (at < 1) return this.tell({ type: 'refused', to: 'swap', id: m.id, error: `no plugin with key ${m.key} after the first in the chain` });
      let next: ClapHost | null = null;
      let links: Link[];
      try {
        next = ClapHost.of(new WebAssembly.Module(m.module), m.pluginId);
        links = [linkOf(this.chain[at - 1], next), ...(at + 1 < this.chain.length ? [linkOf(next, this.chain[at + 1])] : [])];
        started(next);
      } catch (err) {
        // (the new one, if it was made — never the one before)
        destroyed(next);
        return this.tell({ type: 'refused', to: 'swap', id: m.id, error: messageOf(err) });
      }
      destroyed(this.chain[at] ?? null);
      // (what the one swapped out passed the one after it ends there: a note it began would ring on)
      const cut = this.links[at];
      this.chain[at] = this.sized(next);
      this.keys[at] = ++this.lastKey;
      this.links.splice(at - 1, links.length, ...links);
      this.events[at] = [];
      this.silenced(at + 1, cut);
      this.tellLoaded(m.id);
    } else if (m.type === 'remove') {
      // the plugin goes — the one before passes what it sends to the one after it, or it is refused
      const at = this.placeOf(m.key);
      if (at < 1) return this.tell({ type: 'refused', to: 'remove', id: m.id, error: `no plugin with key ${m.key} after the first in the chain` });
      let link: Link | null = null;
      try {
        if (at + 1 < this.chain.length) link = linkOf(this.chain[at - 1], this.chain[at + 1]);
      } catch (err) {
        return this.tell({ type: 'refused', to: 'remove', id: m.id, error: messageOf(err) });
      }
      destroyed(this.chain[at]);
      const cut = this.links[at];
      this.chain.splice(at, 1);
      this.keys.splice(at, 1);
      this.events.splice(at, 1);
      this.links.splice(at - 1, 2, ...(link ? [link] : []));
      this.silenced(at, cut);
      this.tellLoaded(m.id);
    } else if (m.type === 'events') {
      const at = this.placeOf(m.key);
      if (at < 0) return this.tell({ type: 'refused', to: 'events', error: m.key === undefined ? 'no plugin loaded' : `no plugin with key ${m.key} in the chain` });
      if (!Array.isArray(m.events)) return this.tell({ type: 'refused', to: 'events', error: 'events are a list' });
      // (refused here, before a block: a wrong event of the caller's is not the plugin failing)
      const events = m.events.map((e) => ({ ...e, time: 0 }));
      try {
        inBlock(events, BLOCK);
      } catch (err) {
        return this.tell({ type: 'refused', to: 'events', error: messageOf(err) });
      }
      this.events[at].push(...events);
    } else if (m.type === 'transport') {
      // (a tempo CLAP's transport can carry: events.h, its beats in fixed point — fixedpoint.h)
      if (typeof m.playing !== 'boolean' || !Number.isFinite(m.bpm) || m.bpm <= 0)
        return this.tell({ type: 'refused', to: 'transport', error: `a transport playing or not, at a tempo above 0 bpm — not ${String(m.playing)} at ${String(m.bpm)}` });
      if (m.playing && !this.playing) this.beat = 0;
      this.playing = m.playing;
      this.bpm = m.bpm;
    } else if (m.type === 'fromPage') {
      // (between two blocks, as every call of the plugin's main thread here — its answer goes to the page at once)
      const host = this.chain[this.placeOf(m.key)];
      if (!host) return this.tell({ type: 'refused', to: 'fromPage', error: m.key === undefined ? 'no plugin loaded' : `no plugin with key ${m.key} in the chain` });
      if (!host.page) return this.tell({ type: 'refused', to: 'fromPage', error: `"${host.descriptor.name}" has no page (clap.webview/3)` });
      try {
        host.fromPage(new Uint8Array(m.bytes));
      } catch (err) {
        // (the plugin failed in its own code: gone with its chain, as one that fails while playing)
        return this.stopped(host, err);
      }
      this.tellPage();
    } else if (m.type === 'stop') {
      this.drop();
    }
  }

  /** A plugin of the chain made, started and put at its end, with a key of its own — one that fails is destroyed. */
  private made(p: ChainPlugin): ClapHost {
    let host: ClapHost | null = null;
    try {
      host = ClapHost.of(new WebAssembly.Module(p.module), p.pluginId);
      started(host);
    } catch (err) {
      destroyed(host);
      throw err;
    }
    this.chain.push(this.sized(host));
    this.keys.push(++this.lastKey);
    this.events.push([]);
    return host;
  }

  /** Its page's window is the main thread's: a size the plugin asks for is taken and said there, with its key — one not
   *  in the chain (yet: being made) is refused it. */
  private sized(host: ClapHost): ClapHost {
    host.onResize = (width, height) => {
      const at = this.chain.indexOf(host);
      if (at < 0) return false;
      this.tell({ type: 'resize', width, height, key: this.keys[at] });
      return true;
    };
    return host;
  }

  /** Every note of the plugin at `at` ended — it was passed them over `link` — and of each after it that takes notes
   *  on from it, in its dialect (a wildcard note off: events.h; MIDI's All Notes Off): the one passing them is gone or
   *  another, and a note it began would ring on (a note effect between need not pass a wildcard on). Notes the main
   *  thread gave them end too. */
  private silenced(at: number, link: Link | undefined): void {
    for (let l = link; l?.notes && at < this.chain.length; l = this.links[at], at++)
      this.events[at].push(...inDialect([{ time: 0, type: 'off', key: -1, channel: -1, port: 0 }], l.notes));
  }

  private tellLoaded(id: number): void {
    const host = this.chain[0];
    this.tell({
      type: 'loaded',
      id,
      key: this.keys[0],
      name: host.descriptor.name,
      notes: host.notes,
      audioIn: host.audioIn,
      audioOut: host.audioOut,
      page: pageOf(host),
      after: this.chain.slice(1).map((h, i) => ({ key: this.keys[i + 1], name: h.descriptor.name, page: pageOf(h) })),
    });
  }

  /** The chain goes (one that failed may fail its destroy too: it is gone all the same). */
  private drop(): void {
    for (const h of this.chain) destroyed(h);
    this.chain = [];
    this.keys = [];
    this.links = [];
    this.events = [];
  }

  /** A plugin failed in its own code: the chain goes with it — said, with the one that failed. */
  private stopped(host: ClapHost, err: unknown): void {
    const name = host.descriptor.name;
    this.drop();
    this.tell({ type: 'stopped', name, error: messageOf(err) });
  }

  /** What each plugin sent its page since (clap.webview/3 send), each message's bytes handed over with its key. */
  private tellPage(): void {
    this.chain.forEach((h, at) => {
      while (h.toPage.length) {
        // (a copy of the plugin's memory already: its own buffer, handed over)
        const bytes = h.toPage.shift()!.buffer;
        this.tell({ type: 'toPage', bytes, key: this.keys[at] }, [bytes]);
      }
    });
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const chain = this.chain;
    const out = outputs[0];
    if (!chain.length || !out) return true;
    const given = inputs[0] ?? [];
    const events = this.events;
    this.events = chain.map(() => []);
    // (the plugin playing: the one that failed, when one does)
    let i = 0;
    try {
      for (const h of chain) h.setTransport(this.playing, this.bpm, this.beat);
      if (this.playing) this.beat += (BLOCK * this.bpm) / (60 * sampleRate);
      // (an input not connected is silence; a mono source feeds every channel the plugin takes)
      let played = chain[0].process(events[0], channels(given, chain[0].audioIn));
      for (i = 1; i < chain.length; i++) {
        const link = this.links[i - 1];
        // (the notes it sent this block, on the next one's first note port, in its dialect — with the main thread's)
        const sent = chain[i - 1].sentNotes();
        const notes = link.notes ? inDialect(sent.map((n) => ({ ...n, port: 0 })), link.notes) : [];
        const ins = link.sound ? channels(played, chain[i].audioIn) : channels([], chain[i].audioIn);
        played = chain[i].process([...events[i], ...notes].sort((a, b) => a.time - b.time), ins);
      }
      // (the last one's notes go nowhere: taken, not kept)
      chain[chain.length - 1].sentNotes();
      for (let c = 0; c < out.length; c++) out[c].set(played[c] ?? played[0] ?? new Float32Array(BLOCK));
      this.tellPage();
    } catch (err) {
      // (a plugin that fails is gone with its chain — the main thread hears which and why, the audio thread goes on)
      this.stopped(chain[Math.min(i, chain.length - 1)], err);
    }
    return true;
  }
}

/** `n` channels of sound from `given`: a mono one on every channel, none given silence. */
function channels(given: Float32Array[], n: number): Float32Array[] {
  return Array.from({ length: n }, (_, c) => given[c] ?? given[0] ?? new Float32Array(BLOCK));
}

/** What `before` passes `next`: its notes where it sends them and `next` takes them (sentNotes reads CLAP's note events,
 *  so its note output port is of CLAP's dialect — note-ports.h), its sound where it has some and `next` takes it. Refused
 *  where it passes nothing: a chain where a plugin hears nothing, not a silence found while playing. */
function linkOf(before: ClapHost, next: ClapHost): Link {
  const [a, b] = [before.descriptor.name, next.descriptor.name];
  const out = before.noteOutPorts[0];
  const port = next.notePorts[0];
  let notes: Link['notes'] = null;
  if (out && port) {
    if (dialectOf(out) !== 'clap') throw new Error(`"${a}" sends its notes as MIDI — this host passes CLAP's note events on`);
    notes = dialectOf(port);
    if (!notes) throw new Error(`"${b}" takes notes neither as CLAP's nor as MIDI — it cannot play "${a}"'s`);
  }
  const sound = before.audioOut > 0 && next.audioIn > 0;
  if (notes || sound) return { notes, sound };
  if (port)
    throw new Error(before.audioOut > 0
      ? `"${a}" sends no notes (no note output port), only sound — "${b}" takes no sound, it would hear none`
      : `"${a}" sends no notes (no note output port) and no sound — "${b}" after it would hear none`);
  if (out) throw new Error(`"${b}" takes no notes (no note input port) — it cannot play "${a}"'s`);
  throw new Error(`"${a}" sends no sound "${b}" takes, and no notes — "${b}" after it would hear nothing`);
}

/** The plugin's page, when it offers one — a page it cannot say is none. */
function pageOf(host: ClapHost): WorkletPage {
  if (!host.page) return null;
  try {
    return { uri: host.pageUri(), ...host.pageSize() };
  } catch {
    return null;
  }
}

/** A plugin activated and started — one that will not start processing is refused it: plugin.h's process is for a
 *  plugin processing, and clap-validator fails one whose start_processing returns false. */
function started(h: ClapHost): void {
  h.activate(sampleRate, BLOCK);
  if (!h.startProcessing()) throw new Error(`"${h.descriptor.name}" did not start processing (start_processing returned false)`);
}

/** A plugin destroyed — one that failed may fail its destroy too: it is gone all the same. */
function destroyed(h: ClapHost | null): void {
  try {
    h?.destroy();
  } catch {
    // (gone all the same)
  }
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

registerProcessor('webclap-host', WebClapHostProcessor);
