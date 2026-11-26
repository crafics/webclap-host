# webclap-host

A host for [WebCLAP](https://github.com/WebCLAP) plugins (WCLAP): it loads any `.wclap` — a WebAssembly module
that speaks [CLAP](https://cleveraudio.org) — and plays it, as the CLAP headers and the WebCLAP README describe it.
No dependencies; it runs in a browser, in an AudioWorklet and in Node.

Being built: taken out of [faustwasm-webclap](https://github.com/crafics/faustwasm-webclap), whose `ClapHost` plays
only the plugins that package builds. This one is for anyone's plugin, proven against the native clap-validator and
against plugins from other toolchains.

## Licence

MIT.
