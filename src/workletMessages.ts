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

/** What the main thread tells the worklet (`@faustwave/webclap-host/worklet`, processor `webclap-host`) over its port. */
export type WorkletMessage =
  /** The plugin to play from now on, as its module's bytes (the chain before it goes) — answered `loaded` or `failed`.
   *  `after`: the plugins after it, in order, each played in the same block — what the last one plays is what sounds.
   *  Each passes the next what it sends and the next takes: its notes (clap.note-ports, an output → an input), its sound
   *  (clap.audio-ports, out → in), or both; a chain where one passes nothing is refused (a note effect → an instrument
   *  → an effect: notes, then sound). */
  | ({ type: 'load'; after?: ChainPlugin[] } & ChainPlugin)
  /** Another plugin at place `at` of the chain (1: the first after the plugin; the plugin itself is not swapped — it is
   *  loaded; the place after the last: one added at its end): the others play on as they are — answered `loaded`, or
   *  `refused` (the one before plays on). */
  | ({ type: 'swap'; at: number } & ChainPlugin)
  /** The plugin at place `at` of the chain goes (1: the first after the plugin), the one before it passing what it
   *  sends to the one after it — answered `loaded`, or `refused` when that one would hear nothing (it stays). */
  | { type: 'remove'; at: number }
  /** Events for the next block — each on its first frame (the main thread cannot know where a block begins) — for the
   *  plugin at place `at` of the chain (0, the plugin loaded, when none is given). */
  | { type: 'events'; events: ClapEvent[]; at?: number }
  /** The transport from the next block on: playing (a play begins at beat 0) or standing, at `bpm` — every plugin's. */
  | { type: 'transport'; playing: boolean; bpm: number }
  /** A message from a plugin's page (clap.webview/3 receive): its bytes — the page of the plugin at place `at` of the
   *  chain (0, the plugin loaded, when none is given). */
  | { type: 'fromPage'; bytes: ArrayBuffer; at?: number }
  /** The chain goes; silence. */
  | { type: 'stop' };

/** A plugin's page: where it is (clap.webview/3 get_uri) and its size (clap.gui get_size) — null: none, or none it can
 *  say. */
export type WorkletPage = { uri: string; width: number; height: number } | null;

/** What the plugin says of itself once loaded: its name (its descriptor's), whether it takes notes (clap.note-ports),
 *  its channels of sound in and out (clap.audio-ports, the first port each), its page; the plugins after it, in order:
 *  their names and pages. */
export interface WorkletLoaded {
  type: 'loaded';
  name: string;
  notes: boolean;
  audioIn: number;
  audioOut: number;
  page: WorkletPage;
  after: { name: string; page: WorkletPage }[];
}

/** What the worklet tells the main thread. */
export type WorkletReply =
  | WorkletLoaded
  /** The load failed, or a plugin of the chain failed while playing (the chain is gone then; the worklet plays silence). */
  | { type: 'failed'; error: string }
  /** What a plugin sends its page (clap.webview/3 send): the bytes, for the page — of the plugin at place `at`. */
  | { type: 'toPage'; bytes: ArrayBuffer; at: number }
  /** A message the worklet does not pass on (events off CLAP's ranges or of no known type, a swap that cannot be, a page's
   *  message no plugin there takes): why, and the type of the message it answers (`to`) — the chain plays on. */
  | { type: 'refused'; to: 'swap' | 'remove' | 'events' | 'fromPage'; error: string }
  /** The size a plugin asks for its page (clap.gui request_resize — taken) — the plugin at place `at`. */
  | { type: 'resize'; width: number; height: number; at: number };
