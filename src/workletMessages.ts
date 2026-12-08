/*
 * Copyright (c) 2026 Mani Weber
 * SPDX-License-Identifier: MIT
 */
import type { ClapEvent } from './host.js';

/** What the main thread tells the worklet (`@faustwave/webclap-host/worklet`, processor `webclap-host`) over its port. */
export type WorkletMessage =
  /** The plugin to play from now on, as its module's bytes (the one before it goes) — answered `loaded` or `failed`.
   *  `instrument`: one after it that plays the notes it sends, in the same block, and is what sounds (a note effect →
   *  an instrument); the plugin must send notes (clap.note-ports, an output), the instrument take them. */
  | { type: 'load'; module: Uint8Array<ArrayBuffer>; pluginId?: string; instrument?: { module: Uint8Array<ArrayBuffer>; pluginId?: string } }
  /** Another instrument after the plugin (one loaded with one): the plugin plays on as it is — answered `loaded`, or
   *  `refused` (the instrument before plays on). */
  | { type: 'instrument'; module: Uint8Array<ArrayBuffer>; pluginId?: string }
  /** Events for the next block — each on its first frame (the main thread cannot know where a block begins). */
  | { type: 'events'; events: ClapEvent[] }
  /** The transport from the next block on: playing (a play begins at beat 0) or standing, at `bpm`. */
  | { type: 'transport'; playing: boolean; bpm: number }
  /** A message from the plugin's page (clap.webview/3 receive): its bytes. */
  | { type: 'fromPage'; bytes: ArrayBuffer }
  /** The plugin goes; silence. */
  | { type: 'stop' };

/** What the plugin says of itself once loaded: its name (its descriptor's), whether it takes notes (clap.note-ports),
 *  its channels of sound in and out (clap.audio-ports, the first port each), its page (clap.webview/3 get_uri,
 *  clap.gui get_size — null: none, or none it can say); the instrument after it, when one was loaded: its name. */
export interface WorkletLoaded {
  type: 'loaded';
  name: string;
  notes: boolean;
  audioIn: number;
  audioOut: number;
  page: { uri: string; width: number; height: number } | null;
  instrument?: string;
}

/** What the worklet tells the main thread. */
export type WorkletReply =
  | WorkletLoaded
  /** The load failed, or the plugin failed while playing (it is gone then; the worklet plays silence). */
  | { type: 'failed'; error: string }
  /** What the plugin sends its page (clap.webview/3 send): the bytes, for the page. */
  | { type: 'toPage'; bytes: ArrayBuffer }
  /** A message the worklet does not pass on (events off CLAP's ranges or of no known type): why — the plugin plays on. */
  | { type: 'refused'; error: string }
  /** The size the plugin asks for its page (clap.gui request_resize — taken). */
  | { type: 'resize'; width: number; height: number };
