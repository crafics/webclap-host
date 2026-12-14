/*
 * Copyright (c) 2026 Mani Weber
 * SPDX-License-Identifier: MIT
 */
import type { ClapEvent } from './host.js';

/** A plugin of a chain: its module's bytes, and which of the module's plugins (its first, when none is named). */
export interface ChainPlugin {
  module: Uint8Array<ArrayBuffer>;
  pluginId?: string;
}

/** A branch of the chain: the plugins one note output port of the first plugin feeds, in order — a note effect whose
 *  parts send on ports of their own (a sequencer's tracks), each part played by its own instrument (note-ports.h: a
 *  plugin's ports, as many as it has; events.h: a note's port_index). */
export interface ChainBranch {
  port: number;
  plugins: ChainPlugin[];
}

/** What the main thread tells the worklet (`@faustwave/webclap-host/worklet`, processor `webclap-host`) over its port.
 *  A request (`load`, `swap`, `remove`) carries an `id` of the caller's, and its answer the same `id` — as WebCLAP's
 *  reference host answers its requests. A plugin of the chain is named by its `key` (said in `loaded`): a plugin keeps
 *  its key while others come and go, so a message meant for it reaches it or is refused — never another one. */
export type WorkletMessage =
  /** The plugin to play from now on, as its module's bytes (the chain before it goes) — answered `loaded` or `failed`.
   *  `after`: the plugins after it, in order, each played in the same block — what the last one plays is what sounds.
   *  Each passes the next what it sends and the next takes: its notes (clap.note-ports, an output → an input), its sound
   *  (clap.audio-ports, out → in), or both; a chain where one passes nothing is refused (a note effect → an instrument
   *  → an effect: notes, then sound). `branches` instead: a chain each of the first plugin's note output ports named,
   *  fed the notes of that port alone — what the ends of the branches play, together, is what sounds. */
  | ({ type: 'load'; id: number; after?: ChainPlugin[]; branches?: ChainBranch[] } & ChainPlugin)
  /** Another plugin in place of the one after the first with `key` — none given: one added at the chain's end (the
   *  first is not swapped: it is loaded; a chain of branches has no one end: refused). The others play on as they are — answered `loaded`, or `refused` (the one
   *  before plays on). */
  | ({ type: 'swap'; id: number; key?: number } & ChainPlugin)
  /** The plugin after the first with `key` goes, the one before it passing what it sends to the one after it —
   *  answered `loaded`, or `refused` when that one would hear nothing (it stays). */
  | { type: 'remove'; id: number; key: number }
  /** Events for the next block — each on its first frame (the main thread cannot know where a block begins) — for the
   *  plugin with `key` (the first, when none is given).
   *  `at`: when they sound, in seconds on the AudioContext's clock (its currentTime) — kept until the block that time
   *  falls in, each on that block's frame of it; a time already past: the next block, as without. */
  | { type: 'events'; events: ClapEvent[]; key?: number; at?: number }
  /** The transport from the next block on: playing (a play begins at beat 0) or standing, at `bpm` (above 0) — every
   *  plugin's (process.h: each process call's). */
  | { type: 'transport'; playing: boolean; bpm: number }
  /** A message from a plugin's page (clap.webview/3 receive): its bytes — the page of the plugin with `key` (the first,
   *  when none is given). */
  | { type: 'fromPage'; bytes: ArrayBuffer; key?: number }
  /** The chain goes; silence. */
  | { type: 'stop' };

/** A plugin's page: where it is (clap.webview/3 get_uri) and its size (clap.gui get_size) — null: none, or none it can
 *  say. */
export type WorkletPage = { uri: string; width: number; height: number } | null;

/** What the plugin says of itself once loaded — the answer to the request `id`: its key, its name (its descriptor's),
 *  whether it takes notes (clap.note-ports), its channels of sound in and out (clap.audio-ports, the first port each),
 *  its page; the plugins after it, in order: their keys, names and pages, and what each hears — the key of the one before
 *  it, and its note output port it is fed (-1: every one, as in a chain without branches). */
export interface WorkletLoaded {
  type: 'loaded';
  id: number;
  key: number;
  name: string;
  notes: boolean;
  audioIn: number;
  audioOut: number;
  page: WorkletPage;
  after: { key: number; name: string; page: WorkletPage; from: number; port: number }[];
}

/** What the worklet tells the main thread. */
export type WorkletReply =
  | WorkletLoaded
  /** The load `id` failed: none of the chain plays (the worklet plays silence). */
  | { type: 'failed'; id: number; error: string }
  /** A plugin of the chain failed while playing, or in what its page sent it: the chain is gone (the worklet plays
   *  silence) — which plugin, and why. Answers no request. */
  | { type: 'stopped'; name: string; error: string }
  /** What a plugin sends its page (clap.webview/3 send): the bytes, for the page — of the plugin with `key`. */
  | { type: 'toPage'; bytes: ArrayBuffer; key: number }
  /** A message the worklet does not take (a swap or remove that cannot be — the answer to its `id` —, events off CLAP's
   *  ranges or of no known type, a page's message no plugin there takes, a transport off its range): why, and the type
   *  of the message it answers (`to`) — the chain plays on. */
  | { type: 'refused'; to: 'swap' | 'remove' | 'events' | 'fromPage' | 'transport'; error: string; id?: number }
  /** The size a plugin asks for its page (clap.gui request_resize — taken) — the plugin with `key`. */
  | { type: 'resize'; width: number; height: number; key: number };
