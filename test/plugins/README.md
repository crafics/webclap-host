# WCLAPs of other toolchains, for the tests (T5)

Each folder as it lies in [WebCLAP/examples](https://github.com/WebCLAP/examples) at `dfb8220af7ce`, with the licence
that folder carries (the repository's root carries none; only these folders are taken). Fetched 26.11.2026.

| Folder | What | Licence |
|---|---|---|
| `clack/` | `clack_plugin_gain.wasm`, `clack_plugin_polysynth.wasm` — [clack](https://github.com/prokopyl/clack)'s examples (Rust) | MIT or Apache-2.0 (`LICENSE-MIT.txt`, `LICENSE-APACHE.txt`) |
| `signalsmith-basics/` | `basics.wclap.tar.gz` — [Signalsmith Basics](https://github.com/Signalsmith-Audio/basics), six effects (wasi-sdk) | MIT (`LICENSE.txt`) |
| `faustwave/` | `up-a-third.wclap.tar.gz` — a note effect (key 60 in, 64 out), built from `up-a-third.dsp` beside it with `faustwave build plugin` (faustwasm-webclap 2.2.0) | MIT (ours) |
| `signalsmith-clap-cpp/` | `example-plugins.wclap.tar.gz` — [signalsmith-clap-cpp](https://github.com/geraintluff/signalsmith-clap-cpp)'s four examples (wasi-sdk) | BSL-1.0 (`LICENSE.txt`) |

Not here: openDAW Commons' Simple Sine (Emscripten) - its licence not yet read at its source; the test takes it from
`FW_WCLAP_CORPUS` where it is.
