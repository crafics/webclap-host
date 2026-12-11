# webclap-host — architecture

Status: **the target**, written before the code moves here (the refactor's P2). Today the host is `ClapHost` in
faustwasm-webclap (`src/host.ts`), which plays only the plugins that package builds. What it does wrong against the
standards is measured there (its tests T1, T5); this document is what replaces it.

## What it is

A host for WCLAPs — WebAssembly modules that export the CLAP API — **any** WCLAP, not one toolchain's. Its rules come from
two places and from nowhere else:

- **CLAP**: the headers of [free-audio/clap](https://github.com/free-audio/clap) (`plugin.h`, `host.h`, `ext/*.h`).
- **WCLAP**: the WebCLAP README, "Technical description" ([WebCLAP/.github](https://github.com/WebCLAP/.github)).

Where neither says, the host does not invent: it leaves the thing out, or follows what CLAP's own helpers do
([free-audio/clap-helpers](https://github.com/free-audio/clap-helpers), MIT) and says so in the code.

No dependencies. It runs in a browser, in an AudioWorklet (no `TextEncoder` there) and in Node. One thread.

## Layers

```
 bytes / URL ─► [bundle]   a .wasm, or a .tar.gz expanding to the bundle directory (module.wasm at its top; nested:
                           searched, and said)
            ─► [loader]   compile; imports: WASI preview1 (wasi_snapshot_preview1), memory (env.memory: imported when
                           the module imports it — shared if it says so — else its export); exactly one exported table,
                           found by its type; malloc (or cabi_realloc) required, free optional; _initialize when
                           exported; wasm32 (clap_entry's integer type checked; wasm64 refused with a sentence)
            ─► [entry]    clap_entry.init(bundle path in the WASI file system), get_factory("clap.plugin-factory"),
                           every descriptor (get_plugin_count), create by id; deinit at the end
            ─► [plugin]   the lifecycle as plugin.h orders it, kept by a state machine (below)
            ─► [process]  32-bit buffers per audio port (64-bit only where a port asks and the caller wants it),
                           events in and out on their sample, the transport, steady_time (−1 when unknown)
            ─► [host side] a full clap_host (clap_version, name, vendor, url, version; get_extension,
                           request_restart, request_process, request_callback) and the host extensions below
```

### The lifecycle

`create → init → activate → start_processing → process … → stop_processing → deactivate → destroy`, with the checks
and texts of clap-helpers (`plugin.hxx`, `CheckingLevel::Minimal`): activated twice, an invalid rate or block size,
deactivated twice, start/stop/reset/process on a deactivated plugin, start or stop twice, process without start,
destroy while active, latency or tail before activate. The host never breaks them, whatever its caller asks: it
activates a plugin again only after deactivating it, starts processing before a block, stops before deactivating,
deactivates before destroying; asks latency and tail only while active. Each call into the plugin's lifecycle is one
private method (`pluginActivate` …, `callProcess`), and the tests watch exactly those (`test/lifecycle.ts`, T1) — on
every way this host and faustwasm-webclap play a plugin.

### Plugin extensions it asks for

Each asked by its id and used **only when the plugin returns it** (`host.h`: "returns null if not supported"):
`clap.params`, `clap.state`, `clap.audio-ports`, `clap.note-ports` (the dialect the plugin prefers: CLAP notes, else
MIDI), `clap.latency`, `clap.tail`, `clap.gui` and `clap.webview/3` (a page), `clap.remote-controls`,
`clap.note-name`, `clap.voice-info`, `clap.render` (`setRenderMode`), `clap.audio-ports-config` (only for `info`).

### Host extensions it offers

`clap.log`, `clap.params`, `clap.state`, `clap.latency`, `clap.tail`, `clap.audio-ports`, `clap.note-ports`,
`clap.thread-check`, `clap.gui`, `clap.webview/3` — each with every function its header declares (none left NULL), as
the header says it behaves; where a header leaves a choice to a one-thread host (`thread-check`), the choice is written
beside it with the header's line. What a plugin tells through them reaches the caller; the host decides nothing about
it.

### WASI

`wasi_snapshot_preview1` as the README asks of a host "where possible": the bundle read-only in its file system (at the
path given to `init`), stdout/stderr to the log (`fd_write` on 1 and 2), the clock, random numbers; every other call an
error code (`ENOSYS`), never a trap. The signatures, constants and layouts are wasi-libc's `wasip1.h` (`src/wasi.ts`
names each); reference implementation: WebCLAP's `wasi.wasm` (MIT). Opening files in the bundle (`path_open`) is not
offered yet — no WCLAP met so far imports it; the bundle is pre-opened (descriptor 3) at the path `init` is given.
An imported memory is made as the module's binary declares it (limits, shared), read from its bytes
(`src/memoryImport.ts`) — the JavaScript API does not tell them, and the README leaves a browser host to guess. **Threads** (`wasi:thread-spawn`): not
offered — a plugin that asks for them is refused at load with a sentence (one thread here).

## What is the caller's

Mixing, routing, latency compensation between plugins, where a state is stored, how a page is framed on screen —
an application's (FaustWave's engine), not this package's. The host hands out what CLAP gives: values, states as bytes,
latency, tail, the page's messages.

## Info, offline

`info()` — what clap-info writes of one plugin (its JSON's `plugins[i]`, free-audio/clap-info @04c932f5): the same keys,
the same values, so a reader of clap-info's JSON reads it. Activated as clap-info does when it is not (48 kHz, blocks
of up to 4096), and left as it was. Beyond clap-info only where CLAP is: `webview` among the window APIs it asks
(gui.h's `CLAP_WINDOW_API_WEBVIEW`); a note-ports extension it lacks says `implemented`, where clap-info misspells it.

`renderOffline` — a plugin played as a host plays it, block after block, its events on their frames (CLAP's time, over
the whole render), the transport at a tempo or standing; `clap.render` set to offline where the plugin has it. A
function over the host, no mixer: one plugin, its first audio port.

## Validate

`validate` — clap-validator's tests carried over, named after its command (the same names, steps and texts), played through this host: on
any system, without a native host. It must say what the native validator says for the same plugin, built from the
commit it follows (faustwasm-webclap `test/native.test.ts`); its own tests are named `fw-*`.

## Tests

| | What | Where |
|---|---|---|
| T1 | the lifecycle (strict mode) on every way the host plays | here |
| T3 | `validate` against the native validator | here, where `CLAP_VALIDATOR` and `WCLAP_BRIDGE` are set |
| T6 | `info` as clap-info writes it; `renderOffline` the same whatever the blocks, an event outside it an error | here |
| T5 | WCLAPs of other toolchains: Emscripten (openDAW Commons' Simple Sine, CC0), Rust (clack gain, polysynth: MIT/Apache), wasi-sdk with imported shared memory (Signalsmith basics: MIT; signalsmith-clap-cpp: BSL-1.0), AssemblyScript (as-clap's example: BSL-1.0) — loaded, played, every lifecycle step, a state where they have one | here, the plugins with their licences under `test/plugins/` |

## Extending it

The way CLAP extends: a new extension is one more id the host asks for or offers, with its struct; nothing else
changes. A draft extension (`ext/draft/*`) only with its versioned id, as the header names it.
