/*
 * Copyright (c) 2026 Mani Weber
 * SPDX-License-Identifier: MIT
 */

/**
 * A host for any WCLAP, as the CLAP headers and the WebCLAP README describe one (ARCHITECTURE.md): it loads the module
 * (WASI, its memory, its table, its allocator), keeps the plugin's lifecycle, plays blocks with their events on their
 * samples, and offers the host side CLAP names. One thread; no dependencies — it runs in an AudioWorklet too.
 *
 * The plugin calls back into the host (the event list, the state streams) through its function table, and a table holds
 * only wasm functions — so a few lines of wasm, written here as bytes, wrap the JavaScript ones.
 */

import { CLAP_CORE_SPACE, CLAP_EVENT, writeExpression, writeMidi, writeNote, writeParam, writeTransport } from './clapEvents.js';
import { NOTE_EXPRESSION, type NoteExpression, type NotePort } from './notes.js';
import { utf8Decode, utf8Encode } from './utf8.js';
import { wasiImports } from './wasi.js';
import { memoryImportOf, type MemoryImport } from './memoryImport.js';
import { bundleOf } from './bundle.js';

/** How many of what the plugin told (values, gestures) are kept until told() takes them. */
const TOLD_KEPT = 1024;

/** The host extensions offered beyond params, log and webview (ext/*.h at CLAP 1.2.10), each struct's functions in its
 *  header's order, by their trampolines. */
const HOST_EXTENSIONS: Record<string, string[]> = {
  'clap.state': ['dirty'],
  'clap.latency': ['latencyChanged'],
  'clap.tail': ['tailChanged'],
  'clap.audio-ports': ['portsFlag', 'portsRescan'],
  'clap.note-ports': ['dialects', 'notesRescan'],
  'clap.thread-check': ['isMain', 'isAudio'],
  'clap.gui': ['hints', 'resize', 'show', 'hide', 'closed'],
  'clap.preset-load/2': ['presetError', 'presetLoaded'],
};

/** A provider of the module's preset-discovery factory; `sameDescriptor`: the provider carries the descriptor the factory gave. */
export interface ClapPresetProvider {
  id: string;
  name: string;
  vendor: string;
  sameDescriptor: boolean;
}
/** A preset the module offers (ClapHost.presets): its provider, name, load key (null: the location is the preset), its
 *  location (kind 0 a file, its absolute path; 1 in the plugin, no path), the plugins it is for, its flags (null: the
 *  location's). */
export interface ClapPreset {
  provider: string;
  name: string;
  key: string | null;
  location: { kind: number; path: string | null };
  pluginIds: { abi: string; id: string }[];
  flags: number | null;
}

export type ClapEvent =
  /** A note (CLAP_EVENT_NOTE_ON / OFF / CHOKE, clap_event_note): velocity 0..1; key, channel, port and noteId -1: every
   *  one (events.h's wildcard; a note on takes none) — channel and port 0, noteId -1 unless given. */
  | { time: number; type: 'on' | 'off' | 'choke'; key: number; velocity?: number; channel?: number; port?: number; noteId?: number }
  /** A note expression (clap_event_note_expression; notes.ts NOTE_EXPRESSION), of the notes its address matches — key,
   *  channel, port and noteId -1 (unless given: every one). */
  | { time: number; type: 'expression'; expression: NoteExpression; value: number; key?: number; channel?: number; port?: number; noteId?: number }
  | { time: number; type: 'param'; id: number; value: number }
  /** A MIDI 1.0 message (clap_event_midi): on the plugin's note port `port` (0 unless given). */
  | { time: number; type: 'midi'; data: [number, number, number]; port?: number }
  /** Any CLAP event as its bytes (its header included, at most EVENT_SIZE) — what a host that tests the plugin sends. */
  | { time: number; type: 'raw'; bytes: Uint8Array };

/** The transport a block is given (clap_event_transport); null: free-running (no transport pointer). */
export interface ClapTransport {
  flags: number;
  /** In CLAP's fixed point (beats and seconds × 2^31). */
  songPosBeats: bigint;
  songPosSeconds: bigint;
  tempo: number;
  tempoInc: number;
  loopStartBeats: bigint;
  loopEndBeats: bigint;
  loopStartSeconds: bigint;
  loopEndSeconds: bigint;
  barStart: bigint;
  barNumber: number;
  tsigNum: number;
  tsigDenom: number;
}

/** A note event (on, off, choke) — of the host's or of a plugin's note output. */
export type ClapNote = Extract<ClapEvent, { type: 'on' | 'off' | 'choke' }>;
/** What a plugin's note output sends: its notes, and the MIDI messages it sends beside them (a controller: CLAP has
 *  none of its own, events.h). */
export type ClapSent = ClapNote | Extract<ClapEvent, { type: 'midi' }>;

/** What the plugin told the host in a block or a flush: a value, or a gesture's begin or end. */
export type ClapOut = { type: 'value'; id: number; value: number } | { type: 'begin' | 'end'; id: number };

export interface ClapParam {
  id: number;
  name: string;
  min: number;
  max: number;
  init: number;
  stepped: boolean;
  /** CLAP_PARAM_IS_AUTOMATABLE. */
  automatable: boolean;
  /** CLAP_PARAM_IS_ENUM: its values have names. */
  named: boolean;
  /** CLAP_PARAM_IS_READONLY: an output of the plugin (a bargraph) — it tells the value, no one sets it. */
  readonly: boolean;
  /** CLAP_PARAM_IS_HIDDEN: shown to no one. */
  hidden: boolean;
  /** The groups it lies in (`a/b`). */
  module: string;
  /** clap_param_info.flags, whole (CLAP_PARAM_*): the ones above and the rest — periodic, bypass, per note, modulatable. */
  flags: number;
}

/** What clap-info writes of one plugin (its JSON's `plugins[i]`; github.com/free-audio/clap-info @04c932f5,
 *  main.cpp, info-params.cpp, info-ports.cpp, info-other-extensions.cpp): the same keys, the same values. */
export interface ClapInfo {
  descriptor: { name: string; version?: string; id: string; vendor?: string; description?: string; features?: string[] };
  'plugin-index': number;
  /** By extension id (CLAP_EXT_*): each `implemented`, and what clap-info reads of the ones it reads. */
  extensions: Record<string, { implemented: boolean; [key: string]: unknown }>;
}
/** One param as clap-info writes it: its id in hex (`0x…`), its flags by clap-info's names. */
export interface ClapInfoParam {
  id: string;
  module: string;
  name: string;
  values: { min: number; max: number; default: number; current: number };
  flags?: string[];
}

/** The host's functions the plugin calls, by their place in the table after `base`. */
const TRAMPOLINES = ['size', 'get', 'write', 'read', 'push', 'ext', 'send', 'flush', 'rescan', 'log', 'restart', 'request', 'callback', 'clear', 'dirty', 'latencyChanged', 'tailChanged', 'portsFlag', 'portsRescan', 'dialects', 'notesRescan', 'isMain', 'isAudio', 'hints', 'resize', 'show', 'hide', 'closed', 'idxFiletype', 'idxLocation', 'idxSoundpack', 'idxExt', 'recError', 'recBegin', 'recPluginId', 'recSoundpack', 'recFlags', 'recCreator', 'recDescription', 'recTimestamps', 'recFeature', 'recExtra', 'presetError', 'presetLoaded'];

// the C structs on wasm32, their offsets
const PLUGIN = { desc: 0, init: 8, destroy: 12, activate: 16, deactivate: 20, start: 24, stop: 28, reset: 32, process: 36, extension: 40, mainThread: 44 };
/** The CLAP version this host is written against (version.h at 1.2.10): clap_host.clap_version. */
const CLAP_VERSION = [1, 2, 10];
/** A preset location's kind (preset-discovery.h). */
const LOCATION = { file: 0, plugin: 1 };
const DESC = { id: 12, name: 16, vendor: 20, url: 24, manual: 28, support: 32, version: 36, description: 40, features: 44 };
const INFO = { id: 0, flags: 4, name: 12, module: 268, min: 1296, max: 1304, init: 1312, size: 1320 };
/** The flags clap-info names, by its names (info-params.cpp, info-ports.cpp) — CLAP_PARAM_IS_ENUM is not among them. */
const PARAM_FLAGS: [number, string][] = [
  [1 << 0, 'stepped'], [1 << 1, 'periodic'], [1 << 2, 'hidden'], [1 << 3, 'readonly'], [1 << 4, 'bypass'],
  [1 << 5, 'auto'], [1 << 6, 'auto-noteid'], [1 << 7, 'auto-key'], [1 << 8, 'auto-channel'], [1 << 9, 'auto-port'],
  [1 << 10, 'mod'], [1 << 11, 'mod-noteid'], [1 << 12, 'mod-key'], [1 << 13, 'mod-channel'], [1 << 14, 'mod-port'],
  [1 << 15, 'requires-process'],
];
const AUDIO_PORT_FLAGS: [number, string][] = [
  [1, 'CLAP_AUDIO_PORT_IS_MAIN'], [2, 'CLAP_AUDIO_PORT_SUPPORTS_64BITS'], [4, 'CLAP_AUDIO_PORT_PREFERS_64BITS'], [8, 'CLAP_AUDIO_PORT_REQUIRES_COMMON_SAMPLE_SIZE'],
];
const NOTE_DIALECTS: [number, string][] = [
  [1, 'CLAP_NOTE_DIALECT_CLAP'], [2, 'CLAP_NOTE_DIALECT_MIDI'], [4, 'CLAP_NOTE_DIALECT_MIDI_MPE'], [8, 'CLAP_NOTE_DIALECT_MIDI2'],
];
/** CLAP's window APIs (gui.h, CLAP_WINDOW_API_*): clap-info's four and webview. */
const WINDOW_APIS = ['cocoa', 'win32', 'x11', 'wayland', 'webview'];
/** The extensions clap-info tells only whether a plugin implements (main.cpp: CLAP 1.2.0's list), by their ids at
 *  CLAP 1.2.11. */
const IMPLEMENTED_ONLY = [
  'clap.ambisonic/3', 'clap.ambisonic.draft/3', 'clap.audio-ports-activation/2', 'clap.audio-ports-activation/draft-2',
  'clap.audio-ports-config-info/1', 'clap.audio-ports-config-info/draft-0', 'clap.configurable-audio-ports/1',
  'clap.configurable-audio-ports.draft1', 'clap.context-menu/1', 'clap.context-menu.draft/0', 'clap.event-registry',
  'clap.extensible-audio-ports/1', 'clap.log', 'clap.param-indication/4', 'clap.param-indication.draft/4',
  'clap.posix-fd-support', 'clap.preset-load/2', 'clap.preset-load.draft/2', 'clap.remote-controls/2',
  'clap.remote-controls.draft/2', 'clap.render', 'clap.resource-directory/1', 'clap.state-context/2', 'clap.surround/4',
  'clap.surround.draft/4', 'clap.thread-check', 'clap.thread-pool', 'clap.timer-support', 'clap.track-info/1',
  'clap.track-info.draft/1', 'clap.transport-control/1', 'clap.triggers/1', 'clap.tuning/2', 'clap.voice-info',
];
/** Room for each event (the largest, clap_event_transport, is 104 bytes), and how many the pool has room for at first —
 *  it grows with a block that brings more: CLAP sets no limit on a block's events (events.h), so neither does this host. */
const EVENT_SIZE = 112;
const EVENTS_AT_FIRST = 1024;
/** sizeof(clap_event_transport). */
const TRANSPORT_SIZE = 104;

/** The wrappers: size(list), get(list, i), write(stream, ptr, n), read(stream, ptr, n), push(list, event), the host's
 *  get_extension(host, id), its clap.webview send(host, ptr, n), its clap.params request_flush(host) and rescan(host,
 *  flags), its clap.log log(host, severity, msg), the host's request_restart, request_process and request_callback(host),
 *  its clap.params clear(host, id, flags), and the functions of the host extensions it offers (HOST_EXTENSIONS) —
 *  each calls its import. */
function trampolineBytes(): Uint8Array<ArrayBuffer> {
  const str = (s: string) => [s.length, ...[...s].map((c) => c.charCodeAt(0))];
  // a section's size as LEB128 (the import section passes 127 bytes)
  const uleb = (n: number): number[] => (n < 0x80 ? [n] : [(n & 0x7f) | 0x80, ...uleb(n >>> 7)]);
  const section = (id: number, body: number[]) => [id, ...uleb(body.length), ...body];
  const names = TRAMPOLINES;
  // (then the preset discovery's: the indexer's four, the metadata receiver's ten, clap.preset-load's two)
  const types = [0, 1, 2, 2, 1, 1, 3, 4, 5, 6, 4, 4, 4, 6, 4, 4, 4, 1, 5, 0, 5, 0, 0, 4, 3, 0, 0, 5, 1, 1, 1, 1, 6, 3, 5, 5, 5, 5, 5, 7, 5, 6, 9, 8];
  const params = [1, 2, 3, 3, 2, 2, 3, 1, 2, 3, 1, 1, 1, 3, 1, 1, 1, 2, 2, 1, 2, 1, 1, 1, 3, 1, 1, 2, 2, 2, 2, 2, 3, 3, 2, 2, 2, 2, 2, 3, 2, 3, 6, 4];
  const bodies = names.map((_, i) => {
    const b = [0, ...Array.from({ length: params[i] }, (_, k) => [0x20, k]).flat(), 0x10, i, 0x0b];
    return [b.length, ...b];
  });
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...section(1, [10, 0x60, 1, 0x7f, 1, 0x7f, 0x60, 2, 0x7f, 0x7f, 1, 0x7f, 0x60, 3, 0x7f, 0x7f, 0x7e, 1, 0x7e, 0x60, 3, 0x7f, 0x7f, 0x7f, 1, 0x7f, 0x60, 1, 0x7f, 0, 0x60, 2, 0x7f, 0x7f, 0, 0x60, 3, 0x7f, 0x7f, 0x7f, 0, 0x60, 3, 0x7f, 0x7e, 0x7e, 0, 0x60, 4, 0x7f, 0x7f, 0x7f, 0x7f, 0, 0x60, 6, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0]),
    ...section(2, [names.length, ...names.flatMap((n, i) => [...str('h'), ...str(n), 0x00, types[i]])]),
    ...section(3, [names.length, ...types]),
    ...section(7, [names.length, ...names.flatMap((n, i) => [...str(n), 0x00, names.length + i])]),
    ...section(10, [names.length, ...bodies.flat()]),
  ]); // prettier-ignore
}

/** A WCLAP instantiated as the WebCLAP README ("Technical description") asks: its memory, its one function table
 *  (found by its type, not its name), an allocator (`malloc`, or WASI's `cabi_realloc`; `free` when it has one),
 *  `clap_entry` (wasm32), `_initialize` run when it exports one (a reactor's constructors). */
interface Wclap {
  memory: WebAssembly.Memory;
  table: WebAssembly.Table;
  malloc(n: number): number;
  free(p: number): void;
  entry: number;
  /** Where the module's own lines (WASI stdout and stderr) go: the host playing it. */
  log: (severity: number, message: string) => void;
  /** Its entry initialised, and how many of its plugins live. */
  inited: boolean;
  live: number;
}
function wclapOf(module: WebAssembly.Module, memoryImport: MemoryImport | null, bundle: string): Wclap {
  // the imports a WCLAP may have (WebCLAP README): WASI preview1, a memory; anything else is refused by name
  const imports: Record<string, Record<string, WebAssembly.ImportValue>> = {};
  const wasi: string[] = [];
  let imported: WebAssembly.Memory | null = null;
  for (const i of WebAssembly.Module.imports(module)) {
    if (i.module === 'wasi_snapshot_preview1' && i.kind === 'function') wasi.push(i.name);
    else if (i.kind === 'memory') {
      const m = memoryImport;
      if (!m || m.module !== i.module || m.name !== i.name) throw new Error(`the plugin imports a memory (${i.module}.${i.name}) whose limits are read from its bytes: load it from them (ClapHost.load)`);
      if (m.shared && typeof SharedArrayBuffer === 'undefined') throw new Error('the plugin imports shared memory: it needs SharedArrayBuffer (in a browser, a cross-origin isolated page)');
      imported = new WebAssembly.Memory({ initial: m.initial, maximum: m.maximum, shared: m.shared } as WebAssembly.MemoryDescriptor);
      (imports[i.module] ??= {})[i.name] = imported;
    } else if (i.module === 'wasi' && i.name === 'thread-spawn') throw new Error('the plugin starts threads of its own (wasi thread-spawn): this host plays on one thread');
    else throw new Error(`the plugin imports ${i.module}.${i.name} (${i.kind}), which this host does not offer (a WCLAP may import WASI and its memory)`);
  }
  const w = { log: (_s: number, _m: string) => {}, inited: false, live: 0 } as unknown as Wclap;
  if (wasi.length) imports.wasi_snapshot_preview1 = wasiImports(wasi, { memory: () => w.memory, bundle, log: (s, m) => w.log(s, m) });
  const x = new WebAssembly.Instance(module, imports).exports as Record<string, unknown>;
  const tables = Object.values(x).filter((v): v is WebAssembly.Table => v instanceof WebAssembly.Table);
  if (tables.length !== 1) throw new Error(`a WCLAP exports exactly one function table (WebCLAP README); this one exports ${tables.length}`);
  // (imported and exported both: the import counts — README)
  const memory = imported ?? x.memory;
  if (!(memory instanceof WebAssembly.Memory)) throw new Error('the module has no memory: neither imported nor exported');
  if (!(x.clap_entry instanceof WebAssembly.Global)) throw new Error('the module exports no clap_entry');
  if (typeof x.clap_entry.value !== 'number') throw new Error('a wasm64 WCLAP: this host plays wasm32 ones (the WebCLAP README: "you should probably build your WCLAPs as wasm32")');
  const fn = (name: string) => (typeof x[name] === 'function' ? (x[name] as (...a: number[]) => number) : null);
  const malloc = fn('malloc');
  const realloc = fn('cabi_realloc');
  if (!malloc && !realloc) throw new Error('the module exports no malloc or cabi_realloc (WebCLAP README)');
  // cabi_realloc(prev, prevSize, alignment, newSize): allocates when prevSize is 0, frees when newSize is 0 (README)
  const sizes = new Map<number, number>();
  const alloc = malloc
    ? (n: number) => malloc(n)
    : (n: number) => {
        const p = realloc!(0, 0, 8, n);
        sizes.set(p, n);
        return p;
      };
  const free = fn('free');
  const release = free
    ? (p: number) => void free(p)
    : realloc && !malloc
      ? (p: number) => {
          realloc(p, sizes.get(p) ?? 0, 8, 0);
          sizes.delete(p);
        }
      : () => {}; // malloc without free (allowed): what the host took stays taken
  Object.assign(w, { memory, table: tables[0], malloc: alloc, free: release });
  fn('_initialize')?.();
  // (read after the constructors: a global they set - AssemblyScript's clap_entry is 0 until _initialize allocates it)
  w.entry = x.clap_entry.value as number;
  return w;
}

/** A block's events as CLAP asks for them — each on a whole frame of the block, in time order (events.h: "The host will
 *  deliver these sorted in sample order"); what is not is refused, not written as some other frame. */
export function inBlock(events: ClapEvent[], n: number): ClapEvent[] {
  let last = 0;
  for (const e of events) {
    if (!EVENT_TYPES.has(e.type)) throw new Error(`an event of type ${String(e.type)}`);
    if (e.type === 'expression' && !Object.hasOwn(NOTE_EXPRESSION, e.expression)) throw new Error(`a note expression ${String(e.expression)} (notes.ts NOTE_EXPRESSION)`);
    if (!Number.isInteger(e.time)) throw new Error(`an event at frame ${e.time} — a frame is a whole number`);
    if (!(e.time >= 0 && e.time < n)) throw new Error(`an event at frame ${e.time}, outside the block's 0..${n - 1}`);
    if (e.type === 'on' || e.type === 'off' || e.type === 'choke') noteOf(e);
    if (e.time < last) throw new Error(`an event at frame ${e.time} after one at ${last} (events.h: sorted in sample order)`);
    last = e.time;
  }
  return events;
}

const EVENT_TYPES = new Set<unknown>(['on', 'off', 'choke', 'expression', 'param', 'midi', 'raw']);

/** A note as events.h has it (clap_event_note): key 0..127 and channel 0..15 — -1 every one, except on a note on
 *  ("A note-on event with a '-1' for port, channel or key is invalid") —, velocity 0..1. */
function noteOf(e: { type: 'on' | 'off' | 'choke'; key: number; velocity?: number; channel?: number }): void {
  const least = e.type === 'on' ? 0 : -1;
  if (!(Number.isInteger(e.key) && e.key >= least && e.key <= 127)) throw new Error(`a note ${e.type} at key ${e.key} — CLAP's keys are ${least}..127 (events.h)`);
  if (e.channel !== undefined && !(Number.isInteger(e.channel) && e.channel >= least && e.channel <= 15)) throw new Error(`a note ${e.type} on channel ${e.channel} — CLAP's channels are ${least}..15 (events.h)`);
  if (e.velocity !== undefined && !(e.velocity >= 0 && e.velocity <= 1)) throw new Error(`a note ${e.type} at velocity ${e.velocity} — CLAP's velocity is 0..1 (events.h)`);
}

export class ClapHost {
  /** Where this host says the plugin's bundle is (clap_entry.init) — the plugin's page is a `file:` URI under it. */
  static readonly BUNDLE = '/plugin.wclap';
  /** The name this host gives itself (clap_host.name) — a plugin's page may look by it; set before a plugin is loaded. */
  static NAME = 'webclap-host';
  /** clap_host.vendor, url, version (host.h): who made the host, where it is, which version. */
  static VENDOR = 'webclap-host';
  static URL = 'https://github.com/crafics/webclap-host';
  static VERSION = '0.1.0';
  /** What the plugin told through the host extensions (ext/*.h): state dirty (state.h mark_dirty), latency and tail
   *  changed, its ports and note ports to be read again, its window's resize hints, the size it asked for last (taken
   *  when `onResize` takes it), its window closed. */
  get toldHost(): Readonly<typeof this.told_> {
    return this.told_;
  }
  /** The plugin asks for a size of its page (gui.h request_resize: its width and height, at least its smallest): true —
   *  the window that shows the page is that size now; false or none — refused (a host without a window). */
  onResize: ((width: number, height: number) => boolean) | null = null;
  private told_ = { stateDirty: 0, latencyChanged: 0, tailChanged: 0, portsRescan: 0, notesRescan: 0, resizeHints: 0, resizeAsked: null as { width: number; height: number } | null, guiClosed: 0, presetsLoaded: 0, presetErrors: [] as string[] };
  /** How often the plugin asked to be restarted (clap_host.request_restart): deactivated and activated again — the
   *  caller's to do, between blocks. */
  restartAsked = 0;
  /** How often the plugin asked to be processed (clap_host.request_process) — a caller that sleeps a plugin wakes it. */
  processAsked = 0;
  /** A callback asked (clap_host.request_callback), not yet run. */
  private callbackDue = false;
  /** Where the plugin is in its lifecycle (plugin.h): the host keeps the order, whatever its caller asks. */
  private active = false;
  private processing = false;
  /** clap_process.steady_time: the frames processed since activate. */
  private steady = 0n;
  readonly descriptor: { id: string; name: string; vendor: string; version: string; features: string[] };
  /** The ids of every plugin the module's factory offers (clap_plugin_factory), in its order. */
  readonly plugins: string[] = [];
  readonly params: ClapParam[] = [];
  readonly audioIn: number;
  readonly audioOut: number;
  /** Each audio port's channels, input and output (clap.audio-ports); `audioIn`, `audioOut`: the first port's. */
  readonly inPorts: number[] = [];
  readonly outPorts: number[] = [];
  readonly notes: boolean;
  /** Each note input port as it declares itself (clap.note-ports, input side), in its order. */
  readonly notePorts: NotePort[] = [];
  /** Each note output port as it declares itself (clap.note-ports, output side), in its order. */
  readonly noteOutPorts: NotePort[] = [];
  /** The plugin has a state (clap.state). */
  get hasState(): boolean {
    return !!this.stateExt;
  }
  /** The plugin offers a page (clap.gui with the webview API, clap.webview/3). */
  readonly page: boolean;
  /** What the plugin sent its page (clap.webview/3 send), in order. */
  readonly toPage: Uint8Array<ArrayBuffer>[] = [];
  /** How often the plugin asked for a flush (clap.params request_flush). */
  flushesAsked = 0;
  /** How often the plugin said its values changed (clap.params rescan, CLAP_PARAM_RESCAN_VALUES) — after a state loaded. */
  rescansAsked = 0;
  /** What the plugin said through clap.log, in order: its severity (CLAP_LOG_*) and its text. */
  readonly logs: { severity: number; message: string }[] = [];
  private x: Wclap;
  /** What this host took of the module's memory for its plugin — given back when the plugin is destroyed. */
  private owned = new Set<number>();
  private host = 0;
  private hostWebview = 0;
  private hostParams = 0;
  private hostLog = 0;
  private hostExts = new Map<string, number>();
  /** Inside one of the plugin's [audio-thread] functions (thread-check). */
  private inAudio = false;
  /** The plugin's gui made (clap.gui create), to be destroyed with it. */
  private guiMade = false;
  private outEvents: ClapOut[] = [];
  /** What the plugin told, kept for told() — the latest TOLD_KEPT: a host that never asks (an engine playing its
   *  plugins) let it grow on the audio thread for as long as it played. */
  private tell(e: ClapOut): void {
    this.outEvents.push(e);
    if (this.outEvents.length > TOLD_KEPT) this.outEvents.splice(0, this.outEvents.length - TOLD_KEPT);
  }
  /** Each read-only param's value as the plugin last told it (an output: a bargraph) — a host keeps the latest. */
  private outputValues = new Map<number, number>();
  private readonlyIds = new Set<number>();
  /** Every event the plugin pushed in the last block (or since, outside one; until `pushed()`): its time, type and
   *  space (a testing host checks them). */
  private outRaw: { time: number; type: number; space: number }[] = [];
  /** The notes and MIDI messages the plugin sent in the last block (a note port's output — a note effect's,
   *  `notes()`), as a host passes them on: the input events' shape (sentNotes). */
  private outNotes: ClapSent[] = [];
  /** At most this many bytes a state stream moves in one call (0: all asked) — a host that reads or writes in pieces. */
  streamChunk = 0;
  private outList = 0;
  private plugin = 0;
  private paramsExt = 0;
  private entryAt = 0;
  private factoryAt = 0;
  private descAt = 0;
  private stateExt = 0;
  private events: number[] = [];
  private stream: number[] = [];
  private readAt = 0;
  private base = 0;
  private pool = 0;
  /** How many events the pool has room for now. */
  private poolRoom = 0;
  private list = 0;
  private transport = 0;
  /** Destroyed (plugin.h: nothing is called after destroy). */
  private gone = false;
  private proc = 0;
  /** What the last activate took (its buffers, its event pool, its structs) — given back by the next one. */
  private activation: number[] = [];
  private ins: number[] = [];
  private outs: number[] = [];
  private scratch = 0;
  private frames = 0;

  private constructor(x: Wclap, pluginId?: string) {
    this.x = x;
    x.log = (severity, message) => this.logs.push({ severity, message });
    const table = x.table;
    const t: any = new WebAssembly.Instance(new WebAssembly.Module(trampolineBytes()), {
      h: {
        size: () => this.events.length,
        get: (_l: number, i: number) => this.events[i],
        write: (_s: number, p: number, n: bigint) => {
          const k = this.streamChunk ? Math.min(Number(n), this.streamChunk) : Number(n);
          for (const b of new Uint8Array(this.x.memory.buffer, p, k)) this.stream.push(b);
          return BigInt(k);
        },
        read: (_s: number, p: number, n: bigint) => {
          const k = Math.min(Number(n), this.stream.length - this.readAt, this.streamChunk || Infinity);
          new Uint8Array(this.x.memory.buffer).set(this.stream.slice(this.readAt, this.readAt + k), p);
          this.readAt += k;
          return BigInt(k);
        },
        push: (_l: number, e: number) => {
          const d = this.view();
          const type = d.getUint16(e + 10, true);
          const id = d.getUint32(e + 16, true);
          const time = d.getUint32(e + 4, true);
          const space = d.getUint16(e + 8, true);
          this.outRaw.push({ time, type, space });
          // a note on, off or choke (clap_event_note, events.h): its address and velocity as the host's own events carry them
          if (space === CLAP_CORE_SPACE && (type === CLAP_EVENT.noteOn || type === CLAP_EVENT.noteOff || type === CLAP_EVENT.choke)) {
            this.outNotes.push({
              time,
              type: type === CLAP_EVENT.noteOn ? 'on' : type === CLAP_EVENT.noteOff ? 'off' : 'choke',
              key: d.getInt16(e + 24, true),
              velocity: d.getFloat64(e + 32, true),
              channel: d.getInt16(e + 22, true),
              port: d.getInt16(e + 20, true),
              noteId: d.getInt32(e + 16, true),
            });
          }
          // a MIDI message (clap_event_midi): its port and its three bytes
          if (space === CLAP_CORE_SPACE && type === CLAP_EVENT.midi) {
            const b = new Uint8Array(this.x.memory.buffer, e + 18, 3);
            this.outNotes.push({ time, type: 'midi', data: [b[0], b[1], b[2]], port: d.getUint16(e + 16, true) });
          }
          if (type === 5 && this.readonlyIds.has(id)) this.outputValues.set(id, d.getFloat64(e + 40, true));
          else if (type === 5) this.tell({ type: 'value', id, value: d.getFloat64(e + 40, true) });
          else if (type === 7 || type === 8) this.tell({ type: type === 7 ? 'begin' : 'end', id });
          return 1;
        },
        ext: (_h: number, id: number) => {
          const name = this.cstr(id);
          return name === 'clap.webview/3' ? this.hostWebview : name === 'clap.params' ? this.hostParams : name === 'clap.log' ? this.hostLog : (this.hostExts.get(name) ?? 0);
        },
        log: (_h: number, severity: number, msg: number) => {
          this.logs.push({ severity, message: this.cstr(msg) });
        },
        flush: () => {
          this.flushesAsked++;
        },
        rescan: (_h: number, flags: number) => {
          if (flags & 1) this.rescansAsked++;
        },
        send: (_h: number, p: number, n: number) => {
          this.toPage.push(new Uint8Array(this.x.memory.buffer.slice(p, p + n)));
          return 1;
        },
        // clap_host (host.h): what the plugin asks of its host, kept for the caller (restart, process) or done here
        // (a callback: plugin.on_main_thread, after the call it was asked in — this host is one thread)
        restart: () => {
          this.restartAsked++;
        },
        request: () => {
          this.processAsked++;
        },
        callback: () => {
          this.callbackDue = true;
        },
        // clap_host_params.clear: a param's automation and modulation are the caller's (none kept here)
        clear: () => {},
        // the host extensions (ext/*.h): what the plugin tells is counted for the caller; what it asks of a window,
        // this host has none of, is refused (false)
        dirty: () => void this.told_.stateDirty++,
        latencyChanged: () => void this.told_.latencyChanged++,
        tailChanged: () => void this.told_.tailChanged++,
        // (no rescan flag supported: this host reads a plugin's ports once, at its start)
        portsFlag: () => 0,
        portsRescan: () => void this.told_.portsRescan++,
        // the dialects this host sends: CLAP notes and MIDI (CLAP_NOTE_DIALECT_CLAP | _MIDI)
        dialects: () => 3,
        notesRescan: () => void this.told_.notesRescan++,
        // one OS thread (thread-check.h: "The host may mark any OS thread, including the main-thread as the
        // audio-thread"): the audio-thread while the plugin's [audio-thread] functions run, the main-thread otherwise
        isMain: () => (this.inAudio ? 0 : 1),
        isAudio: () => (this.inAudio ? 1 : 0),
        hints: () => void this.told_.resizeHints++,
        resize: (_h: number, w: number, hh: number) => {
          this.told_.resizeAsked = { width: w, height: hh };
          return this.onResize?.(w, hh) ? 1 : 0;
        },
        show: () => 0,
        hide: () => 0,
        closed: () => void this.told_.guiClosed++,
        // the preset discovery's indexer (declared while a provider initialises, and only then) and metadata receiver
        idxFiletype: () => this.declared('declare_filetype'),
        idxSoundpack: () => this.declared('declare_soundpack'),
        idxLocation: (_i: number, loc: number) => {
          if (!this.declared('declare_location')) return 0;
          const d = this.view();
          const [flags, name, kind, at] = [0, 4, 8, 12].map((o) => d.getUint32(loc + o, true));
          const path = at ? this.cstr(at) : null;
          if (kind === LOCATION.file && path === null) this.crawl!.errors.push('The location may not be a null pointer with CLAP_PRESET_DISCOVERY_LOCATION_FILE.');
          else if (kind === LOCATION.file && !path!.startsWith('/')) this.crawl!.errors.push(`'${path}' should be an absolute path, i.e. '/${path}'.`);
          else if (kind === LOCATION.plugin && path !== null) this.crawl!.errors.push('The location must be a null pointer with CLAP_PRESET_DISCOVERY_LOCATION_PLUGIN.');
          else if (kind !== LOCATION.file && kind !== LOCATION.plugin) this.crawl!.errors.push(`Unknown location kind ${kind}.`);
          else this.crawl!.locations.push({ flags, name: name ? this.cstr(name) : '', kind, path });
          return 1;
        },
        idxExt: () => 0,
        recError: (_r: number, os: number, msg: number) => {
          this.crawl?.errors.push(`Load error occurred: OS error code ${os} with the following error message: ${msg ? this.cstr(msg) : ''}`);
        },
        recBegin: (_r: number, name: number, key: number) => {
          const c = this.crawl;
          if (!c?.at) return (c?.errors.push("'begin_preset()' outside 'get_metadata()'."), 0);
          const nameText = name ? this.cstr(name) : null;
          const keyText = key ? this.cstr(key) : null;
          if (c.single) return (c.errors.push("Calling 'begin_preset()' a second time for a non-container (no load key) preset file is not allowed"), 0);
          if (c.keyed && keyText === null) return (c.errors.push("'begin_preset()' was called with a load key for the first time, and without a load key the second time. This is invalid behavior"), 0);
          if (nameText === null && keyText !== null) return (c.errors.push('Container presets must specify a preset name'), 0);
          this.presetDone();
          c.current = { provider: c.provider, name: nameText ?? (c.at.path ?? '').replace(/^.*\//, ''), key: keyText, location: { kind: c.at.kind, path: c.at.path }, pluginIds: [], flags: null };
          if (keyText === null) c.single = true;
          else c.keyed = true;
          return 1;
        },
        recPluginId: (_r: number, id: number) => {
          const p = this.presetOpen('add_plugin_id');
          if (!p) return;
          const abi = this.cstr(this.u32(id));
          if (abi !== 'clap' && abi.trim().toLowerCase() === 'clap') this.crawl!.errors.push(`'${abi}' was provided as an ABI argument. This is probably a typo. The expected value is 'clap' in all lowercase.`);
          else p.pluginIds.push({ abi, id: this.cstr(this.u32(id + 4)) });
        },
        recFlags: (_r: number, flags: number) => {
          const p = this.presetOpen('set_flags');
          if (p) p.flags = flags;
        },
        recSoundpack: () => void this.presetOpen('set_soundpack_id'),
        recCreator: () => void this.presetOpen('add_creator'),
        recDescription: () => void this.presetOpen('set_description'),
        recTimestamps: () => void this.presetOpen('set_timestamps'),
        recFeature: () => void this.presetOpen('add_feature'),
        recExtra: () => void this.presetOpen('add_extra_info'),
        // clap.preset-load (the host's): what became of a preset the plugin was asked to load
        presetError: (_h: number, _kind: number, _loc: number, _key: number, os: number, msg: number) => {
          this.told_.presetErrors.push(`OS error code ${os}: ${msg ? this.cstr(msg) : ''}`);
        },
        presetLoaded: () => void this.told_.presetsLoaded++,
      },
    }).exports;
    this.base = table.length;
    table.grow(TRAMPOLINES.length);
    TRAMPOLINES.forEach((k, i) => table.set(this.base + i, t[k]));
    // clap_host (host.h), every field: clap_version, host_data, name, vendor, url, version, get_extension,
    // request_restart, request_process, request_callback
    this.host = this.take(48);
    {
      // (the texts allocated first: an allocation may grow the memory, and a view taken before it would be gone)
      const texts = [ClapHost.NAME, ClapHost.VENDOR, ClapHost.URL, ClapHost.VERSION].map((t) => this.text(t));
      const d = this.view();
      CLAP_VERSION.forEach((v, i) => d.setUint32(this.host + 4 * i, v, true));
      d.setUint32(this.host + 12, 0, true);
      texts.forEach((p, i) => d.setUint32(this.host + 16 + 4 * i, p, true));
      d.setUint32(this.host + 32, this.base + 5, true);
      d.setUint32(this.host + 36, this.base + 10, true);
      d.setUint32(this.host + 40, this.base + 11, true);
      d.setUint32(this.host + 44, this.base + 12, true);
    }
    this.hostWebview = this.take(4);
    this.view().setUint32(this.hostWebview, this.base + 6, true);
    // clap_host_params: rescan, clear, request_flush
    this.hostParams = this.take(12);
    this.view().setUint32(this.hostParams, this.base + 8, true);
    this.view().setUint32(this.hostParams + 4, this.base + 13, true);
    this.view().setUint32(this.hostParams + 8, this.base + 7, true);
    // clap_host_log: log
    this.hostLog = this.take(4);
    this.view().setUint32(this.hostLog, this.base + 9, true);
    // the other host extensions: each struct, its functions in the header's order
    for (const [id, fns] of Object.entries(HOST_EXTENSIONS)) {
      const at = this.take(4 * fns.length);
      fns.forEach((f, i) => this.view().setUint32(at + 4 * i, this.base + TRAMPOLINES.indexOf(f), true));
      this.hostExts.set(id, at);
    }

    const entry = x.entry;
    // (the entry is initialised once per module instance while it has plugins - plugin-entry.h: init once, deinit after)
    if (!x.inited) {
      if (!this.fn(this.u32(entry + 12))(this.text(ClapHost.BUNDLE))) throw new Error('clap_entry.init failed');
      x.inited = true;
    }
    const factory = this.fn(this.u32(entry + 20))(this.text('clap.plugin-factory'));
    if (!factory) throw new Error('no plugin factory');
    const count = this.fn(this.u32(factory))(factory);
    const descriptors: number[] = [];
    for (let i = 0; i < count; i++) descriptors.push(this.fn(this.u32(factory + 4))(factory, i));
    this.plugins = descriptors.map((d) => this.cstr(this.u32(d + DESC.id)));
    if (!descriptors.length) throw new Error('the plugin factory offers no plugin');
    const desc = pluginId === undefined ? descriptors[0] : descriptors[this.plugins.indexOf(pluginId)];
    if (!desc) throw new Error(`no plugin ${pluginId} in this module (it has ${this.plugins.join(', ')})`);
    [this.entryAt, this.factoryAt, this.descAt] = [entry, factory, desc];
    const features: string[] = [];
    for (let f = this.u32(desc + DESC.features); f && this.u32(f); f += 4) features.push(this.cstr(this.u32(f)));
    this.descriptor = {
      id: this.cstr(this.u32(desc + DESC.id)),
      name: this.cstr(this.u32(desc + DESC.name)),
      vendor: this.cstr(this.u32(desc + DESC.vendor)),
      version: this.cstr(this.u32(desc + DESC.version)),
      features,
    };
    this.plugin = this.fn(this.u32(factory + 8))(factory, this.host, this.u32(desc + DESC.id));
    if (!this.plugin) throw new Error('the factory made no plugin');
    if (!this.fn(this.u32(this.plugin + PLUGIN.init))(this.plugin)) {
      // (plugin.h: "If init returns false, the host must destroy the plugin instance.")
      this.pluginDestroy();
      throw new Error('the plugin did not start (init returned false)');
    }
    x.live++;
    // every audio port's channels (clap.audio-ports: clap_audio_port_info's channel_count at 264); the caller plays the
    // first port of each side, the others get silence and are not read
    const ports = this.extension('clap.audio-ports');
    const channels = (input: boolean): number[] => {
      if (!ports) return [];
      const n = this.fn(this.u32(ports))(this.plugin, input);
      const info = this.take(296);
      const out: number[] = [];
      for (let i = 0; i < n; i++) out.push(this.fn(this.u32(ports + 4))(this.plugin, i, input, info) ? this.u32(info + 264) : 0);
      this.give(info);
      return out;
    };
    this.inPorts = channels(true);
    this.outPorts = channels(false);
    this.audioIn = this.inPorts[0] ?? 0;
    this.audioOut = this.outPorts[0] ?? 0;
    // every note input port's dialects (clap.note-ports: clap_note_port_info — id, supported_dialects at 4,
    // preferred_dialect at 8, name; 268 bytes)
    const notes = this.extension('clap.note-ports');
    if (notes) {
      const n = this.fn(this.u32(notes))(this.plugin, true);
      const info = this.take(268);
      for (let i = 0; i < n; i++)
        if (this.fn(this.u32(notes + 4))(this.plugin, i, true, info)) this.notePorts.push(this.notePortOf(info));
      // …and every note output port's (a note effect's: what it sends, sentNotes)
      const m = this.fn(this.u32(notes))(this.plugin, false);
      for (let i = 0; i < m; i++)
        if (this.fn(this.u32(notes + 4))(this.plugin, i, false, info)) this.noteOutPorts.push(this.notePortOf(info));
      this.give(info);
    }
    this.notes = this.notePorts.length > 0;
    this.paramsExt = this.extension('clap.params');
    this.stateExt = this.extension('clap.state');
    this.page = !!this.extension('clap.gui') && !!this.extension('clap.webview/3');
    // the input events' list and their pool: the plugin's from its start — a host flushes values before it activates
    this.poolRoom = EVENTS_AT_FIRST;
    this.pool = this.take(EVENT_SIZE * this.poolRoom);
    this.list = this.take(12);
    this.view().setUint32(this.list, 0, true);
    this.view().setUint32(this.list + 4, this.base, true);
    this.view().setUint32(this.list + 8, this.base + 1, true);
    this.outList = this.take(8);
    this.view().setUint32(this.outList, 0, true);
    this.view().setUint32(this.outList + 4, this.base + 4, true);
    this.scratch = this.take(INFO.size);
    if (this.paramsExt) {
      const n = this.fn(this.u32(this.paramsExt))(this.plugin);
      for (let i = 0; i < n; i++) {
        this.fn(this.u32(this.paramsExt + 4))(this.plugin, i, this.scratch);
        const d = this.view();
        this.params.push({
          id: this.u32(this.scratch + INFO.id),
          name: this.cstr(this.scratch + INFO.name),
          min: d.getFloat64(this.scratch + INFO.min, true),
          max: d.getFloat64(this.scratch + INFO.max, true),
          init: d.getFloat64(this.scratch + INFO.init, true),
          stepped: (this.u32(this.scratch + INFO.flags) & 1) !== 0,
          automatable: (this.u32(this.scratch + INFO.flags) & (1 << 5)) !== 0,
          named: (this.u32(this.scratch + INFO.flags) & (1 << 16)) !== 0,
          readonly: (this.u32(this.scratch + INFO.flags) & (1 << 3)) !== 0,
          hidden: (this.u32(this.scratch + INFO.flags) & (1 << 2)) !== 0,
          module: this.cstr(this.scratch + INFO.module),
          flags: this.u32(this.scratch + INFO.flags),
        });
      }
      for (const p of this.params) if (p.readonly) this.readonlyIds.add(p.id);
    }
  }

  /** The plugin in `bytes`, started (not yet activated). */
  static async load(bytes: Uint8Array<ArrayBuffer>, pluginId?: string): Promise<ClapHost> {
    return ClapHost.of(await WebAssembly.compile(bytes), pluginId, memoryImportOf(bytes));
  }
  /** The plugin `pluginId` of a WCLAP bundle (its `.tar.gz`; WebCLAP README), started (not yet activated). */
  static async loadBundle(tarGz: Uint8Array, pluginId?: string): Promise<ClapHost> {
    return ClapHost.load((await bundleOf(tarGz)).module, pluginId);
  }
  /** The plugin of a compiled module, started (not yet activated). */
  /** The plugin `pluginId` (by default the factory's first) of a compiled module, started (not yet activated). */
  static of(module: WebAssembly.Module, pluginId?: string, memoryImport: MemoryImport | null = null): ClapHost {
    return new ClapHost(wclapOf(module, memoryImport, ClapHost.BUNDLE), pluginId);
  }
  /** A second plugin from the same module instance (its factory asked again) — as a DAW makes two tracks of one
   *  plugin through the wclap-bridge, which keeps one instance per .wclap. */
  another(pluginId?: string): ClapHost {
    return new ClapHost(this.x, pluginId);
  }

  /** Ready to play at `sampleRate`, blocks of up to `frames`, at `bpm` (the transport not playing). */
  activate(sampleRate: number, frames: number, bpm = 120): void {
    if (!(sampleRate > 0)) throw new Error(`a sample rate of ${sampleRate}`);
    if (!(frames >= 1 && frames <= 2147483647)) throw new Error(`a block of ${frames} frames`);
    // (activated again — another rate, another block size: plugin.h asks for a deactivated plugin)
    if (this.active) this.deactivate();
    this.frames = frames;
    if (!this.pluginActivate(sampleRate, frames)) throw new Error('activate failed');
    this.active = true;
    this.steady = 0n;
    this.runCallback();
    // (activated again — another rate, another block size: the last activation's buffers go back, these replace them)
    for (const p of this.activation) this.give(p);
    this.activation = [];
    this.ins = [];
    this.outs = [];
    const take = (n: number) => {
      const p = this.take(n);
      this.activation.push(p);
      return p;
    };
    // one clap_audio_buffer (24 bytes: data32, data64, channel_count, latency, constant_mask) for every port, each
    // channel a block of silence; the first port's channels are the caller's (ins, outs)
    const buffers = (ports: number[], first: number[]) => {
      const list = take(24 * Math.max(ports.length, 1));
      ports.forEach((n, k) => {
        const arr = take(4 * Math.max(n, 1));
        for (let c = 0; c < n; c++) {
          const ch = take(4 * frames);
          new Float32Array(this.x.memory.buffer, ch, frames).fill(0);
          if (k === 0) first.push(ch);
          this.view().setUint32(arr + 4 * c, ch, true);
        }
        const d = this.view();
        const b = list + 24 * k;
        d.setUint32(b, arr, true);
        d.setUint32(b + 4, 0, true);
        d.setUint32(b + 8, n, true);
        d.setUint32(b + 12, 0, true);
        d.setBigUint64(b + 16, 0n, true);
      });
      return list;
    };
    const ain = buffers(this.inPorts, this.ins);
    const aout = buffers(this.outPorts, this.outs);
    this.transport = take(TRANSPORT_SIZE);
    this.proc = take(40);
    const d = this.view();
    new Uint8Array(this.x.memory.buffer, this.transport, TRANSPORT_SIZE).fill(0);
    d.setUint32(this.transport, TRANSPORT_SIZE, true);
    d.setUint16(this.transport + 10, 9, true); // CLAP_EVENT_TRANSPORT
    d.setUint32(this.transport + 16, 1, true); // has tempo, not playing
    d.setFloat64(this.transport + 40, bpm, true);
    d.setUint32(this.proc + 8, frames, true);
    d.setUint32(this.proc + 12, this.transport, true);
    d.setUint32(this.proc + 16, this.inPorts.length ? ain : 0, true);
    d.setUint32(this.proc + 20, this.outPorts.length ? aout : 0, true);
    d.setUint32(this.proc + 24, this.inPorts.length, true);
    d.setUint32(this.proc + 28, this.outPorts.length, true);
    d.setUint32(this.proc + 32, this.list, true);
    d.setUint32(this.proc + 36, this.outList, true);
  }

  /** One block: `events` on their samples (each on a frame of the block, in time order — refused otherwise), `inputs`
   *  per input channel (what is not given: silence); the output channels (copies).
   *  What the plugin told the host meanwhile: `told()`. */
  process(events: ClapEvent[] = [], inputs: Float32Array[] = []): Float32Array[] {
    this.alive('process');
    this.events = this.inPool(inBlock(events, this.frames));
    // (an input longer than the block is cut to it: its buffer holds one block)
    this.inputsAt(inputs, 0, this.frames);
    this.startIfStopped();
    this.lastStatus = this.callProcess();
    this.events = [];
    const g = new Float32Array(this.x.memory.buffer);
    return this.outs.map((p) => g.slice(p / 4, p / 4 + this.frames));
  }

  /** The host's transport plays (from the next block) or stands. */
  play(playing: boolean): void {
    this.transportReady();
    this.view().setUint32(this.transport + 16, 1 | (playing ? 1 << 4 : 0), true);
  }
  /** The whole transport the next block is given: playing, its tempo, its position in beats. */
  setTransport(playing: boolean, bpm: number, beats: number): void {
    this.transportReady();
    const d = this.view();
    d.setUint32(this.transport + 16, 1 | 2 | (playing ? 1 << 4 : 0), true); // has tempo, has beat time, playing
    d.setBigInt64(this.transport + 24, BigInt(Math.round(beats * 2147483648)), true);
    d.setFloat64(this.transport + 40, bpm, true);
  }

  /** `n` frames (at most the activated block) with `events` (their time from the range's start) into `outputs` from
   *  `from` on — a block split where the transport changes; an effect's `inputs` read from the same place (none: silence). */
  render(outputs: Float32Array[], from: number, n: number, events: ClapEvent[] = [], inputs: Float32Array[] = []): void {
    this.alive('render');
    if (n < 1 || n > this.frames) throw new Error(`a block of 1..${this.frames} frames`);
    this.events = this.inPool(inBlock(events, n));
    this.view().setUint32(this.proc + 8, n, true);
    this.inputsAt(inputs, from, n);
    this.startIfStopped();
    this.lastStatus = this.callProcess();
    this.events = [];
    this.view().setUint32(this.proc + 8, this.frames, true);
    const g = new Float32Array(this.x.memory.buffer);
    for (let c = 0; c < outputs.length && c < this.outs.length; c++) outputs[c].set(g.subarray(this.outs[c] / 4, this.outs[c] / 4 + n), from);
  }

  // the calls into the plugin's lifecycle (clap_plugin), one each: what a watcher of the lifecycle sees (the tests' T1)
  private pluginActivate(sampleRate: number, frames: number): boolean {
    return !!this.fn(this.u32(this.plugin + PLUGIN.activate))(this.plugin, sampleRate, 1, frames);
  }
  private pluginDeactivate(): void {
    this.fn(this.u32(this.plugin + PLUGIN.deactivate))(this.plugin);
  }
  private pluginStart(): boolean {
    return this.audio(() => !!this.fn(this.u32(this.plugin + PLUGIN.start))(this.plugin));
  }
  private pluginStop(): void {
    this.audio(() => this.fn(this.u32(this.plugin + PLUGIN.stop))(this.plugin));
  }
  private pluginReset(): void {
    this.audio(() => this.fn(this.u32(this.plugin + PLUGIN.reset))(this.plugin));
  }
  /** One of the plugin's [audio-thread] functions (plugin.h): this thread is the audio-thread meanwhile. */
  private audio<T>(f: () => T): T {
    this.inAudio = true;
    try {
      return f();
    } finally {
      this.inAudio = false;
    }
  }
  private pluginDestroy(): void {
    this.fn(this.u32(this.plugin + PLUGIN.destroy))(this.plugin);
  }
  /** The transport is the activated one's (activate takes its room; before, there is none to write). */
  private transportReady(): void {
    this.alive('transport');
    if (!this.active) throw new Error('transport before activate');
  }
  /** Each input channel's `n` frames from `from` into the plugin's buffer — what is not given (no channel, or one that
   *  ends before) is silence, not the block before's. */
  private inputsAt(inputs: Float32Array[], from: number, n: number): void {
    const f = new Float32Array(this.x.memory.buffer);
    this.ins.forEach((p, c) => {
      f.fill(0, p / 4, p / 4 + n);
      const given = inputs[c]?.subarray(from, from + n);
      if (given) f.set(given, p / 4);
    });
  }
  /** Processing started when it is not (plugin.h: process only while active and processing) — before a block. */
  private startIfStopped(): void {
    if (!this.active) throw new Error('process before activate');
    if (!this.processing && !this.startProcessing()) throw new Error('start_processing failed');
  }
  /** The plugin's process over the block set up — what it pushes meanwhile is the block's (pushed()). */
  private callProcess(): number {
    if (!this.processing) throw new Error('process while not processing');
    this.outRaw = [];
    this.outNotes = [];
    const d = this.view();
    d.setBigInt64(this.proc, this.steady, true);
    const status = this.audio(() => this.fn(this.u32(this.plugin + PLUGIN.process))(this.plugin, this.proc));
    // (a fresh view: the plugin may have grown its memory while it processed)
    this.steady += BigInt(this.view().getUint32(this.proc + 8, true));
    this.runCallback();
    return status;
  }
  /** plugin.on_main_thread, when the plugin asked for it (clap_host.request_callback): run after the call it was asked
   *  in returns — one thread here, so that call's end is this host's next main-thread moment. */
  private runCallback(): void {
    if (!this.callbackDue) return;
    this.callbackDue = false;
    const f = this.u32(this.plugin + PLUGIN.mainThread);
    if (f) this.fn(f)(this.plugin);
  }
  /** The status the last block returned (clap_process_status: 0 error, 1 continue, 2 continue if not quiet, 3 tail,
   *  4 sleep). */
  lastStatus = 1;
  /** The plugin's lifecycle beyond activate (clap_plugin): deactivate, start and stop processing, reset, destroy. */
  // (each keeps plugin.h's order: what does not fit the plugin's state now is done first, or not asked of the plugin)
  deactivate(): void {
    if (!this.active) return;
    if (this.processing) this.stopProcessing();
    this.pluginDeactivate();
    this.active = false;
    this.runCallback();
  }
  startProcessing(): boolean {
    if (!this.active) throw new Error('start_processing before activate');
    if (this.processing) return true;
    this.processing = this.pluginStart();
    return this.processing;
  }
  stopProcessing(): void {
    if (!this.processing) return;
    this.pluginStop();
    this.processing = false;
  }
  reset(): void {
    if (!this.active) return;
    this.pluginReset();
  }
  destroy(): void {
    this.alive('destroy');
    if (this.active) this.deactivate();
    if (this.guiMade) this.fn(this.u32(this.need(this.extension('clap.gui'), 'clap.gui') + 12))(this.plugin);
    this.pluginDestroy();
    for (const p of this.owned) this.x.free(p);
    this.owned.clear();
    // (the module's last plugin gone: its entry deinitialised - plugin-entry.h)
    if (--this.x.live === 0 && this.x.inited) {
      this.fn(this.u32(this.x.entry + 16))();
      this.x.inited = false;
    }
    this.gone = true;
  }
  /** How big the module instance's memory is now (bytes) — what its plugins have taken of it. */
  memoryBytes(): number {
    return this.x.memory.buffer.byteLength;
  }
  /** The id of the descriptor the plugin instance itself carries (clap_plugin.desc) — the factory's, it should be. */
  instanceDescriptorId(): string {
    return this.cstr(this.u32(this.u32(this.plugin + PLUGIN.desc) + DESC.id));
  }
  /** Every text field and the features of a descriptor: the factory's, or the one the instance carries. */
  descriptorFields(of: 'factory' | 'instance'): Record<string, string | null | string[]> {
    const d = of === 'factory' ? this.descAt : this.u32(this.plugin + PLUGIN.desc);
    const text = (off: number) => (this.u32(d + off) ? this.cstr(this.u32(d + off)) : null);
    const features: string[] = [];
    for (let f = this.u32(d + DESC.features); f && this.u32(f); f += 4) features.push(this.cstr(this.u32(f)));
    return {
      id: text(DESC.id), name: text(DESC.name), vendor: text(DESC.vendor), url: text(DESC.url), manual_url: text(DESC.manual),
      support_url: text(DESC.support), version: text(DESC.version), description: text(DESC.description), features,
    };
  }
  /** Whether the plugin offers this extension (clap_plugin.get_extension not null). */
  hasExtension(id: string): boolean {
    return this.extension(id) !== 0;
  }
  /** Whether the entry gives a factory for this id (clap_plugin_entry.get_factory not null). */
  hasFactory(id: string): boolean {
    const name = this.text(id);
    const f = this.fn(this.u32(this.entryAt + 20))(name);
    this.give(name);
    return f !== 0;
  }
  /** Whether the factory makes a plugin for this id (the one made, if any, destroyed at once). */
  creates(id: string): boolean {
    const name = this.text(id);
    const p = this.fn(this.u32(this.factoryAt + 8))(this.factoryAt, this.host, name);
    this.give(name);
    if (p) this.fn(this.u32(p + PLUGIN.destroy))(p);
    return p !== 0;
  }
  /** What the plugin pushed (output events, in a block or a flush) since the last call: each its time, type, space — taken. */
  pushed(): { time: number; type: number; space: number }[] {
    const out = this.outRaw;
    this.outRaw = [];
    return out;
  }
  /** The notes the plugin sent in the last block (its note output port's — a note effect's), and the MIDI messages
   *  beside them, in its order: the shape `process` takes, so a host hands them to the plugin after it — taken. */
  sentNotes(): ClapSent[] {
    const out = this.outNotes;
    this.outNotes = [];
    return out;
  }
  /** The transport the next blocks are given, whole (clap_event_transport); null: none — a free-running host. */
  setTransportFull(t: ClapTransport | null): void {
    this.transportReady();
    this.view().setUint32(this.proc + 12, t ? this.transport : 0, true);
    if (!t) return;
    writeTransport(this.view(), this.transport, t);
  }
  /** One block of `n` frames (at most the activated block) as a host that checks the plugin plays it: each input channel
   *  written whole (the activated length), each output channel filled with `fill` (as f32 bits) first — what is still
   *  there afterwards the plugin did not write; the whole buffers after, its status, its output constant mask. */
  processChecked(n: number, events: ClapEvent[], inputs: Float32Array[], fill: number): {
    status: number; inputs: Float32Array[]; outputs: Float32Array[]; constantMask: bigint;
  } {
    this.alive('process');
    if (n < 1 || n > this.frames) throw new Error(`a block of 1..${this.frames} frames`);
    this.events = this.inPool(inBlock(events, n));
    this.inputsAt(inputs, 0, this.frames);
    const u = new Uint32Array(this.x.memory.buffer);
    for (const p of this.outs) u.fill(fill >>> 0, p / 4, p / 4 + this.frames);
    const d = this.view();
    const aout = d.getUint32(this.proc + 20, true);
    d.setBigUint64(aout + 16, 0n, true);
    d.setUint32(this.proc + 8, n, true);
    this.startIfStopped();
    const status = this.callProcess();
    this.lastStatus = status;
    this.events = [];
    this.view().setUint32(this.proc + 8, this.frames, true);
    const g = new Float32Array(this.x.memory.buffer);
    return {
      status,
      inputs: this.ins.map((p) => g.slice(p / 4, p / 4 + this.frames)),
      outputs: this.outs.map((p) => g.slice(p / 4, p / 4 + this.frames)),
      constantMask: this.view().getBigUint64(aout + 16, true),
    };
  }

  value(id: number): number {
    this.need(this.paramsExt, 'clap.params');
    if (!this.fn(this.u32(this.paramsExt + 8))(this.plugin, id, this.scratch)) throw new Error(`no value for param ${id}`);
    return this.view().getFloat64(this.scratch, true);
  }
  valueToText(id: number, value: number): string | null {
    this.need(this.paramsExt, 'clap.params');
    return this.fn(this.u32(this.paramsExt + 12))(this.plugin, id, value, this.scratch, 256) ? this.cstr(this.scratch) : null;
  }
  textToValue(id: number, text: string): number | null {
    this.need(this.paramsExt, 'clap.params');
    const at = this.text(text);
    const ok = this.fn(this.u32(this.paramsExt + 16))(this.plugin, id, at, this.scratch);
    this.give(at);
    return ok ? this.view().getFloat64(this.scratch, true) : null;
  }
  /** Param values set outside processing (params.flush) — what the plugin tells back lands in `told()`. */
  flush(events: ClapEvent[] = []): void {
    this.alive('flush');
    this.need(this.paramsExt, 'clap.params');
    this.events = this.inPool(events);
    const call = () => this.fn(this.u32(this.paramsExt + 20))(this.plugin, this.list, this.outList);
    if (this.active) this.audio(call);
    else call();
    this.events = [];
  }
  /** A read-only param's value as the plugin last told it (its CLAP_EVENT_PARAM_VALUE out of a block) — undefined
   *  before it told one. */
  output(id: number): number | undefined {
    return this.outputValues.get(id);
  }
  /** What the plugin told the host of its controls since the last call (values, gestures) — taken; its outputs'
   *  values are kept apart, the latest each (output). */
  told(): ClapOut[] {
    const out = this.outEvents;
    this.outEvents = [];
    return out;
  }
  /** Its latency in samples (clap.latency), its tail in samples (clap.tail; 4294967295: endless) — null without. */
  // (both in samples, so known only once the plugin has its sample rate: asked only while active — clap-helpers
  // reports either asked before activate)
  latency(): number | null {
    if (!this.active) throw new Error('latency before activate');
    const ext = this.extension('clap.latency');
    return ext ? this.fn(this.u32(ext))(this.plugin) >>> 0 : null;
  }
  tail(): number | null {
    if (!this.active) throw new Error('tail before activate');
    const ext = this.extension('clap.tail');
    return ext ? this.fn(this.u32(ext))(this.plugin) >>> 0 : null;
  }
  /** Its pages for a hardware controller (clap.remote-controls/2); null: it offers none. A free place is CLAP_INVALID_ID. */
  remotePages(): { section: string; id: number; name: string; params: number[]; forPreset: boolean }[] | null {
    const ext = this.extension('clap.remote-controls/2');
    if (!ext) return null;
    const out: { section: string; id: number; name: string; params: number[]; forPreset: boolean }[] = [];
    const n = this.fn(this.u32(ext))(this.plugin) >>> 0;
    const at = this.take(552);
    for (let i = 0; i < n; i++) {
      if (!this.fn(this.u32(ext + 4))(this.plugin, i, at)) throw new Error(`clap.remote-controls get ${i} failed`);
      out.push({
        section: this.cstr(at),
        id: this.u32(at + 256),
        name: this.cstr(at + 260),
        params: Array.from({ length: 8 }, (_, k) => this.u32(at + 516 + 4 * k)),
        forPreset: this.view().getUint8(at + 548) !== 0,
      });
    }
    this.give(at);
    return out;
  }
  /** The names it gives keys (clap.note-name); null: it offers none. */
  noteNames(): { name: string; port: number; key: number; channel: number }[] | null {
    const ext = this.extension('clap.note-name');
    if (!ext) return null;
    const out: { name: string; port: number; key: number; channel: number }[] = [];
    const n = this.fn(this.u32(ext))(this.plugin) >>> 0;
    const at = this.take(262);
    for (let i = 0; i < n; i++) {
      if (!this.fn(this.u32(ext + 4))(this.plugin, i, at)) throw new Error(`clap.note-name get ${i} failed`);
      const d = this.view();
      out.push({ name: this.cstr(at), port: d.getInt16(at + 256, true), key: d.getInt16(at + 258, true), channel: d.getInt16(at + 260, true) });
    }
    this.give(at);
    return out;
  }
  /** How the plugin is to render (clap.render set: CLAP_RENDER_REALTIME, CLAP_RENDER_OFFLINE) — true: taken; false: the
   *  plugin refused it, or has no clap.render (it renders as it always does). */
  setRenderMode(mode: 'realtime' | 'offline'): boolean {
    const ext = this.extension('clap.render');
    return !!ext && !!this.fn(this.u32(ext + 4))(this.plugin, mode === 'offline' ? 1 : 0);
  }
  /** Its voices (clap.voice-info get); null: it offers none (not an instrument). */
  voiceInfo(): { count: number; capacity: number; flags: number } | null {
    const ext = this.extension('clap.voice-info');
    if (!ext) return null;
    const info = this.take(16);
    if (!this.fn(this.u32(ext))(this.plugin, info)) throw new Error('clap.voice-info get failed');
    const d = this.view();
    const out = { count: d.getUint32(info, true), capacity: d.getUint32(info + 4, true), flags: Number(d.getBigUint64(info + 8, true)) };
    this.give(info);
    return out;
  }
  /** What clap-info tells of this plugin, as its JSON (ClapInfo): activated first as clap-info does (48 kHz, blocks
   *  of up to 4096; deactivated again after) when it is not — latency and tail are known only then. */
  info(): ClapInfo {
    const was = this.active;
    if (!was) this.activate(48000, 4096);
    try {
      const f = this.descriptorFields('factory');
      const descriptor: ClapInfo['descriptor'] = { name: f.name as string, id: f.id as string };
      if (f.version !== null) descriptor.version = f.version as string;
      if (f.vendor !== null) descriptor.vendor = f.vendor as string;
      if (f.description !== null) descriptor.description = f.description as string;
      if ((f.features as string[]).length) descriptor.features = f.features as string[];
      const ext: ClapInfo['extensions'] = {};
      const no = { implemented: false };
      ext['clap.params'] = this.paramsExt
        ? {
            implemented: true,
            'param-count': this.params.length,
            'param-info': this.params.map((p): ClapInfoParam => {
              const flags = PARAM_FLAGS.filter(([bit]) => p.flags & bit).map(([, name]) => name);
              return {
                id: `0x${p.id.toString(16)}`,
                module: p.module,
                name: p.name,
                values: { min: p.min, max: p.max, default: p.init, current: this.value(p.id) },
                ...(flags.length ? { flags } : {}),
              };
            }),
          }
        : no;
      ext['clap.audio-ports'] = this.audioPortsJson();
      ext['clap.note-ports'] = this.notePortsJson();
      const latency = this.latency();
      ext['clap.latency'] = latency === null ? no : { implemented: true, latency };
      const tail = this.tail();
      ext['clap.tail'] = tail === null ? no : { implemented: true, tail };
      ext['clap.gui'] = this.guiJson();
      const state = this.hasState ? this.saveState() : null;
      ext['clap.state'] = this.hasState ? { implemented: true, 'bytes-written': state?.length ?? 0 } : no;
      const names = this.noteNames();
      ext['clap.note-name'] = names === null ? no : { implemented: true, count: names.length, ...(names.length ? { note_names: names } : {}) };
      ext['clap.audio-ports-config'] = this.audioPortsConfigJson();
      for (const id of IMPLEMENTED_ONLY) ext[id] = { implemented: this.hasExtension(id) };
      return { descriptor, 'plugin-index': this.plugins.indexOf(descriptor.id), extensions: ext };
    } finally {
      if (!was) this.deactivate();
    }
  }
  // (clap-info's createAudioPortsJson: clap_audio_port_info — id 0, name 4, flags 260, channel_count 264, port_type 268,
  // in_place_pair 272)
  private audioPortsJson(): ClapInfo['extensions'][string] {
    const ext = this.extension('clap.audio-ports');
    if (!ext) return { implemented: false };
    const side = (input: boolean) => {
      const n = this.fn(this.u32(ext))(this.plugin, input) >>> 0;
      const at = this.take(296);
      const out: Record<string, unknown>[] = [];
      for (let i = 0; i < n; i++) {
        if (!this.fn(this.u32(ext + 4))(this.plugin, i, input, at)) throw new Error(`clap.audio-ports get ${i} failed`);
        const flags = this.u32(at + 260);
        const fields = AUDIO_PORT_FLAGS.filter(([bit]) => flags & bit).map(([, name]) => name);
        const type = this.u32(at + 268);
        const pair = this.u32(at + 272);
        out.push({
          name: this.cstr(at + 4),
          id: this.u32(at),
          'channel-count': this.u32(at + 264),
          ...(type ? { 'port-type': this.cstr(type) } : {}),
          flags: { value: flags, ...(fields.length ? { fields } : {}) },
          ...(pair !== 0xffffffff ? { 'in-place-pair': pair } : {}),
        });
      }
      this.give(at);
      return out;
    };
    const inputs = side(true);
    const outputs = side(false);
    return { implemented: true, 'input-port-count': inputs.length, 'output-port-count': outputs.length, 'input-ports': inputs, 'output-ports': outputs };
  }
  // (clap-info's createNotePortsJson: clap_note_port_info — id 0, supported_dialects 4, preferred_dialect 8, name 12)
  private notePortsJson(): ClapInfo['extensions'][string] {
    const ext = this.extension('clap.note-ports');
    if (!ext) return { implemented: false };
    const side = (input: boolean) => {
      const n = this.fn(this.u32(ext))(this.plugin, input) >>> 0;
      const at = this.take(268);
      const out: Record<string, unknown>[] = [];
      for (let i = 0; i < n; i++) {
        if (!this.fn(this.u32(ext + 4))(this.plugin, i, input, at)) throw new Error(`clap.note-ports get ${i} failed`);
        const supported = this.u32(at + 4);
        const preferred = this.u32(at + 8);
        const dialects = NOTE_DIALECTS.filter(([bit]) => supported & bit);
        const pref = dialects.find(([bit]) => bit === preferred);
        out.push({
          id: this.u32(at),
          name: this.cstr(at + 12),
          ...(dialects.length ? { dialects: dialects.map(([, name]) => name) } : {}),
          ...(pref ? { preferred: pref[1] } : {}),
        });
      }
      this.give(at);
      return out;
    };
    const inputs = side(true);
    const outputs = side(false);
    return { implemented: true, 'input-port-count': inputs.length, 'output-port-count': outputs.length, 'input-ports': inputs, 'output-ports': outputs };
  }
  // (clap-info's createGuiJson: the window APIs it supports, embedded and floating, and the one it prefers — CLAP's
  // window APIs, webview among them: a WebCLAP plugin's)
  private guiJson(): ClapInfo['extensions'][string] {
    const ext = this.extension('clap.gui');
    if (!ext) return { implemented: false };
    const supported: string[] = [];
    for (const api of WINDOW_APIS)
      for (const floating of [false, true]) {
        const at = this.text(api);
        if (this.fn(this.u32(ext))(this.plugin, at, floating)) supported.push(floating ? `${api}.floating` : api);
        this.give(at);
      }
    const at = this.take(8);
    const out: ClapInfo['extensions'][string] = { implemented: true, api_supported: supported.length ? supported : null };
    if (this.fn(this.u32(ext + 4))(this.plugin, at, at + 4) && this.u32(at))
      out.preferred_api = { api: this.cstr(this.u32(at)), floating: this.view().getUint8(at + 4) !== 0 };
    this.give(at);
    return out;
  }
  // (clap-info's createAudioPortsConfigJson: clap_audio_ports_config — id 0, name 4, input_port_count 260,
  // output_port_count 264, has_main_input 268, main_input_channel_count 272, main_input_port_type 276, has_main_output
  // 280, main_output_channel_count 284, main_output_port_type 288)
  private audioPortsConfigJson(): ClapInfo['extensions'][string] {
    const ext = this.extension('clap.audio-ports-config');
    if (!ext) return { implemented: false };
    const n = this.fn(this.u32(ext))(this.plugin) >>> 0;
    const at = this.take(292);
    const configs: Record<string, unknown>[] = [];
    for (let i = 0; i < n; i++) {
      if (!this.fn(this.u32(ext + 4))(this.plugin, i, at)) throw new Error(`clap.audio-ports-config get ${i} failed`);
      const d = this.view();
      const text = (o: number) => (this.u32(at + o) ? this.cstr(this.u32(at + o)) : null);
      configs.push({
        id: this.u32(at),
        name: this.cstr(at + 4),
        'input-port-count': this.u32(at + 260),
        'output-port-count': this.u32(at + 264),
        'has-main-input': d.getUint8(at + 268) !== 0,
        'main-input-channel-count': this.u32(at + 272),
        'main-input-port_type': text(276),
        'has-main-output': d.getUint8(at + 280) !== 0,
        'main-output-channel-count': this.u32(at + 284),
        'main-output-port_type': text(288),
      });
    }
    this.give(at);
    return { implemented: true, count: n, ...(n ? { configs } : {}) };
  }
  /** The page: its uri (clap.webview/3 get_uri) and its size (clap.gui get_size). */
  pageUri(): string {
    const ext = this.need(this.extension('clap.webview/3'), 'clap.webview/3');
    // (its length with the NUL — clap.webview/3)
    const n = this.fn(this.u32(ext))(this.plugin, 0, 0);
    const at = this.take(n);
    this.fn(this.u32(ext))(this.plugin, at, n);
    const uri = this.cstr(at);
    this.give(at);
    return uri;
  }
  pageSize(): { width: number; height: number } {
    const ext = this.need(this.extension('clap.gui'), 'clap.gui');
    // (gui.h: create before anything else of the gui - the webview window API, not floating; destroyed with the plugin)
    if (!this.guiMade) {
      const api = this.text('webview');
      const made = !!this.fn(this.u32(ext + 8))(this.plugin, api, false);
      this.give(api);
      if (!made) throw new Error('the plugin made no webview gui (clap.gui create)');
      this.guiMade = true;
    }
    const at = this.take(8);
    const ok = this.fn(this.u32(ext + 20))(this.plugin, at, at + 4);
    const size = { width: this.u32(at), height: this.u32(at + 4) };
    this.give(at);
    if (!ok) throw new Error('no size');
    return size;
  }
  /** The presets the module offers (factory/preset-discovery.h), found as a host finds them: each provider of its
   *  preset-discovery factory made with this host's indexer and initialised (its locations declared then, and only then),
   *  each location crawled (get_metadata). Each preset: its provider, name, load key (a container's; null: the location
   *  is the preset), location, the plugins it is for, its flags. Null: no such factory. What clap-validator's preset
   *  tests fail on (preset_discovery.rs, indexer.rs, metadata_receiver.rs, provider.rs) is thrown, all of it; whether a
   *  provider carries the factory's descriptor is told (`sameDescriptor`). */
  presets(): { providers: ClapPresetProvider[]; presets: ClapPreset[] } | null {
    const factory = ['clap.preset-discovery-factory/2', 'clap.preset-discovery-factory/draft-2'].map((id) => {
      const name = this.text(id);
      const f = this.fn(this.u32(this.entryAt + 20))(name);
      this.give(name);
      return f as number;
    }).find((f) => f !== 0);
    if (!factory) return null;
    const errors: string[] = [];
    const providers: ClapPresetProvider[] = [];
    const presets: ClapPreset[] = [];
    // the indexer (preset-discovery.h clap_preset_discovery_indexer): its version, the host's texts, its four functions
    const texts = [ClapHost.NAME, ClapHost.VENDOR, ClapHost.URL, ClapHost.VERSION].map((s) => this.text(s));
    const indexer = this.take(48);
    const receiver = this.take(44);
    {
      const d = this.view();
      CLAP_VERSION.forEach((v, i) => d.setUint32(indexer + 4 * i, v, true));
      texts.forEach((p, i) => d.setUint32(indexer + 12 + 4 * i, p, true));
      d.setUint32(indexer + 28, 0, true);
      ['idxFiletype', 'idxLocation', 'idxSoundpack', 'idxExt'].forEach((f, i) => d.setUint32(indexer + 32 + 4 * i, this.base + TRAMPOLINES.indexOf(f), true));
      d.setUint32(receiver, 0, true);
      ['recError', 'recBegin', 'recPluginId', 'recSoundpack', 'recFlags', 'recCreator', 'recDescription', 'recTimestamps', 'recFeature', 'recExtra'].forEach((f, i) =>
        d.setUint32(receiver + 4 + 4 * i, this.base + TRAMPOLINES.indexOf(f), true));
    }
    const descriptorAt = (p: number) => {
      const text = (o: number) => (this.u32(p + o) ? this.cstr(this.u32(p + o)) : null);
      return { id: text(12), name: text(16), vendor: text(20) };
    };
    const count = this.fn(this.u32(factory))(factory) as number;
    for (let k = 0; k < count; k++) {
      const desc = this.fn(this.u32(factory + 4))(factory, k) as number;
      if (!desc) {
        errors.push(`'clap_preset_discovery_factory::get_descriptor()' returned a null pointer for index ${k}.`);
        continue;
      }
      const of = descriptorAt(desc);
      if (!of.id || !of.name) {
        errors.push(`The provider descriptor at index ${k} has no ${of.id ? 'name' : 'id'}.`);
        continue;
      }
      const id = this.text(of.id);
      this.crawl = { provider: of.id, errors, locations: [], init: true, at: null, single: false, keyed: false, current: null, presets };
      const p = this.fn(this.u32(factory + 8))(factory, indexer, id) as number;
      this.give(id);
      if (!p) {
        errors.push(`'clap_preset_discovery_factory::create()' returned a null pointer for the provider with ID '${of.id}'.`);
        continue;
      }
      const own = this.u32(p) ? descriptorAt(this.u32(p)) : null;
      if (!own) errors.push("The 'desc' field on the 'clap_preset_provider' struct is a null pointer.");
      providers.push({ id: of.id, name: of.name, vendor: of.vendor ?? '', sameDescriptor: !!own && own.id === of.id && own.name === of.name && own.vendor === of.vendor });
      const inited = !!this.fn(this.u32(p + 8))(p);
      this.crawl.init = false;
      if (!inited) errors.push(`'clap_preset_discovery_provider::init()' returned false for the provider with ID '${of.id}'.`);
      else
        for (const at of this.crawl.locations) {
          Object.assign(this.crawl, { at, single: false, keyed: false, current: null });
          const path = at.path === null ? 0 : this.text(at.path);
          const ok = this.fn(this.u32(p + 16))(p, at.kind, path, receiver);
          if (path) this.give(path);
          this.presetDone();
          if (!ok) errors.push(`The preset provider returned false when fetching metadata for ${at.path ?? '<plugin>'}.`);
        }
      this.fn(this.u32(p + 12))(p);
      this.crawl = null;
    }
    for (const p of [indexer, receiver, ...texts]) this.give(p);
    if (errors.length) throw new Error(errors.join('\n'));
    return { providers, presets };
  }
  /** A preset loaded (clap.preset-load/2 from_location): one `presets()` found — whether the plugin took it; what it
   *  told the host of it is in `toldHost` (presetsLoaded, presetErrors). */
  loadPreset(preset: Pick<ClapPreset, 'location' | 'key'>): boolean {
    const l = preset?.location;
    if (!l || !Number.isInteger(l.kind) || (l.path !== null && typeof l.path !== 'string') || (preset.key !== null && typeof preset.key !== 'string'))
      throw new Error("a preset is { location: { kind, path }, key } — one presets() found");
    const ext = this.need(this.extension('clap.preset-load/2'), 'clap.preset-load/2');
    const path = preset.location.path === null ? 0 : this.text(preset.location.path);
    const key = preset.key === null ? 0 : this.text(preset.key);
    const ok = !!this.fn(this.u32(ext))(this.plugin, preset.location.kind, path, key);
    if (path) this.give(path);
    if (key) this.give(key);
    return ok;
  }
  /** A call on the indexer: while the provider initialises — after, an error. */
  private declared(what: string): number {
    if (this.crawl?.init) return 1;
    this.crawl?.errors.push(`Attempt to add to the indexer after the 'clap_preset_discovery_factory::init' call (${what})`);
    return 0;
  }
  /** The preset a receiver call adds to: the one begun — none, an error. */
  private presetOpen(what: string): ClapPreset | null {
    if (this.crawl?.current) return this.crawl.current;
    this.crawl?.errors.push(`No preceding 'begin_preset()' call. This is not valid. (${what})`);
    return null;
  }
  /** The preset begun, finished: kept, when it names a plugin. */
  private presetDone(): void {
    const c = this.crawl;
    if (!c?.current) return;
    if (!c.current.pluginIds.length) c.errors.push(`The preset '${c.current.name}' was defined without setting a plugin ID.`);
    else c.presets.push(c.current);
    c.current = null;
  }
  /** A preset crawl under way (presets()). */
  private crawl: {
    provider: string;
    errors: string[];
    locations: { flags: number; name: string; kind: number; path: string | null }[];
    init: boolean;
    at: { kind: number; path: string | null } | null;
    single: boolean;
    keyed: boolean;
    current: ClapPreset | null;
    presets: ClapPreset[];
  } | null = null;

  /** A message from the page (clap.webview/3 receive): whether the plugin took it. */
  fromPage(bytes: Uint8Array): boolean {
    this.alive('fromPage');
    const ext = this.need(this.extension('clap.webview/3'), 'clap.webview/3');
    const at = this.take(Math.max(bytes.length, 1));
    new Uint8Array(this.x.memory.buffer).set(bytes, at);
    const took = !!this.fn(this.u32(ext + 8))(this.plugin, at, bytes.length);
    this.give(at);
    return took;
  }
  /** The plugin's state (clap.state save); null: it has no state, or would not give it. */
  saveState(): Uint8Array | null {
    if (!this.stateExt) return null;
    const s = this.stateStream(2);
    this.stream = [];
    const ok = this.fn(this.u32(this.stateExt))(this.plugin, s);
    this.give(s);
    return ok ? new Uint8Array(this.stream) : null;
  }
  /** A state loaded into the plugin (clap.state load): whether it took it — a plugin without a state takes none. */
  loadState(bytes: Uint8Array): boolean {
    if (!this.stateExt) return false;
    const s = this.stateStream(3);
    this.stream = [...bytes];
    this.readAt = 0;
    const ok = !!this.fn(this.u32(this.stateExt + 4))(this.plugin, s);
    this.give(s);
    return ok;
  }

  // ---- memory ----
  private view() {
    return new DataView(this.x.memory.buffer);
  }
  private u32(p: number): number {
    return this.view().getUint32(p, true);
  }
  /** A call refused once the plugin is destroyed (plugin.h: nothing is called after destroy) — its memory given back. */
  private alive(what: string): void {
    if (this.gone) throw new Error(`${what} after destroy`);
  }
  private fn(i: number): any {
    this.alive('a call of the plugin');
    return this.x.table.get(i);
  }
  /** A note port of the plugin, from its clap_note_port_info: supported_dialects at 4, preferred_dialect at 8, its
   *  name (CLAP_NAME_SIZE chars) at 12. */
  private notePortOf(info: number): NotePort {
    return { supported: this.u32(info + 4), preferred: this.u32(info + 8), name: this.cstr(info + 12) };
  }
  private cstr(p: number): string {
    const b = new Uint8Array(this.x.memory.buffer);
    let end = p;
    while (b[end]) end++;
    return utf8Decode(b.subarray(p, end));
  }
  private text(s: string): number {
    const bytes = utf8Encode(s);
    const p = this.take(bytes.length + 1);
    const b = new Uint8Array(this.x.memory.buffer);
    b.set(bytes, p);
    b[p + bytes.length] = 0;
    return p;
  }
  private extension(id: string): number {
    const name = this.text(id);
    const ext = this.fn(this.u32(this.plugin + PLUGIN.extension))(this.plugin, name);
    this.give(name);
    return ext;
  }
  /** An extension of the plugin, or an error naming it: a host uses an extension only when the plugin has it
   *  (host.h, plugin.h: get_extension returns NULL for what it does not support). */
  private need(ext: number, id: string): number {
    if (!ext) throw new Error(`the plugin has no ${id}`);
    return ext;
  }
  /** The events written into the pool, for the next call — the pool grown first when they need more room (between two
   *  calls only: the plugin reads the events during a call, never after it). */
  private inPool(events: ClapEvent[]): number[] {
    if (events.length > this.poolRoom) {
      this.give(this.pool);
      this.poolRoom = Math.max(events.length, this.poolRoom * 2);
      this.pool = this.take(EVENT_SIZE * this.poolRoom);
    }
    return events.map((e, i) => this.event(e, this.pool + i * EVENT_SIZE));
  }
  private take(n: number): number {
    this.alive('a call of the plugin');
    const p = this.x.malloc(n);
    this.owned.add(p);
    return p;
  }
  /** A block taken for one call only, given back. */
  private give(p: number): void {
    this.owned.delete(p);
    this.x.free(p);
  }
  private stateStream(slot: number): number {
    const s = this.take(8);
    this.view().setUint32(s, 0, true);
    this.view().setUint32(s + 4, this.base + slot, true);
    return s;
  }
  private event(e: ClapEvent, at: number): number {
    const d = this.view();
    new Uint8Array(this.x.memory.buffer, at, EVENT_SIZE).fill(0);
    if (e.type === 'raw') {
      if (e.bytes.length > EVENT_SIZE) throw new Error(`an event of at most ${EVENT_SIZE} bytes`);
      new Uint8Array(this.x.memory.buffer).set(e.bytes, at);
      return at;
    }
    if (e.type === 'expression' && !Object.hasOwn(NOTE_EXPRESSION, e.expression)) throw new Error(`a note expression ${String(e.expression)} (notes.ts NOTE_EXPRESSION)`);
    if (e.type === 'param') writeParam(d, at, e.time, e.id, e.value);
    else if (e.type === 'midi') writeMidi(d, at, e.time, e.port ?? 0, e.data);
    else if (e.type === 'expression')
      writeExpression(d, at, e.time, { noteId: e.noteId ?? -1, port: e.port ?? -1, channel: e.channel ?? -1, key: e.key ?? -1 }, NOTE_EXPRESSION[e.expression], e.value);
    else if (e.type === 'on' || e.type === 'off' || e.type === 'choke') {
      const type = e.type === 'on' ? CLAP_EVENT.noteOn : e.type === 'off' ? CLAP_EVENT.noteOff : CLAP_EVENT.choke;
      writeNote(d, at, e.time, type, { noteId: e.noteId ?? -1, port: e.port ?? 0, channel: e.channel ?? 0, key: e.key }, e.velocity ?? 0);
    } else throw new Error(`an event of type ${String((e as { type: unknown }).type)}`);
    return at;
  }
}
