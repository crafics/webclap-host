/*
 * Copyright (c) 2026 Mani Weber
 * SPDX-License-Identifier: MIT
 */

// The plugin lifecycle as a host must keep it, watched — the rules and texts of
// free-audio/clap-helpers (MIT), include/clap/helpers/plugin.hxx @a380c978f429, CheckingLevel::Minimal: what a plugin
// built on the helpers reports as `hostMisbehaving`. Not rules of our own: each check below names its line there.
// (The helpers' thread checks — main vs audio thread — have nothing to see here: this host is one thread.)
//
// It watches every ClapHost while it is on (each instance, whoever made it), at the host's own calls into the plugin
// (its private plugin* methods and callProcess), and collects what the helpers would report: a test's tool, for this
// package's tests and a caller's (the host keeps the order itself; this shows it does).
import { ClapHost } from './host.js';

interface State {
  active: boolean;
  processing: boolean;
}

const INT32_MAX = 2 ** 31 - 1;

/** `host`: the ClapHost class to watch (a caller that loads this package's build passes its own). */
export function watchLifecycle(host: { prototype: object } = ClapHost): { violations: string[]; stop(): void } {
  const proto = host.prototype as any;
  const original = { ...Object.fromEntries(['pluginActivate', 'pluginDeactivate', 'pluginStart', 'pluginStop', 'pluginReset', 'callProcess', 'pluginDestroy', 'latency', 'tail'].map((k) => [k, proto[k]])) };
  const states = new WeakMap<object, State>();
  const violations: string[] = [];
  const state = (h: object): State => {
    let s = states.get(h);
    if (!s) states.set(h, (s = { active: false, processing: false }));
    return s;
  };
  const misbehaving = (text: string) => violations.push(text);

  proto.pluginActivate = function (sampleRate: number, frames: number) {
    const s = state(this);
    // ClapHost activates with min 1, max `frames` (host.ts, pluginActivate)
    const [min, max] = [1, frames];
    if (s.active) misbehaving('Plugin was activated twice'); // plugin.hxx:351
    if (sampleRate <= 0) misbehaving(`The plugin was activated with an invalid sample rates: ${sampleRate}`); // :366
    if (min < 1) misbehaving(`The plugin was activated with an invalid minimum frame count: ${min}`); // :373
    if (max > INT32_MAX) misbehaving(`The plugin was activated with an invalid maximum frame count: ${max}`); // :381
    if (min > max) misbehaving(`The plugin was activated with an invalid minmum and maximum frame count: min > max: ${min} > ${max}`); // :389
    const r = original.pluginActivate.call(this, sampleRate, frames);
    s.active = true;
    return r;
  };
  proto.pluginDeactivate = function () {
    const s = state(this);
    if (!s.active) misbehaving('The plugin was deactivated twice.'); // :422
    const r = original.pluginDeactivate.call(this);
    s.active = false;
    return r;
  };
  proto.pluginStart = function () {
    const s = state(this);
    if (!s.active) misbehaving('Host called clap_plugin.start_processing() on a deactivated plugin'); // :445
    else if (s.processing) misbehaving('Host called clap_plugin.start_processing() twice'); // :450
    const r = original.pluginStart.call(this);
    s.processing = s.active && !!r;
    return r;
  };
  proto.pluginStop = function () {
    const s = state(this);
    if (!s.active) misbehaving('Host called clap_plugin.stop_processing() on a deactivated plugin'); // :468
    else if (!s.processing) misbehaving('Host called clap_plugin.stop_processing() twice'); // :473
    const r = original.pluginStop.call(this);
    s.processing = false;
    return r;
  };
  proto.pluginReset = function () {
    if (!state(this).active) misbehaving('Host called clap_plugin.reset() on a deactivated plugin'); // :490
    return original.pluginReset.call(this);
  };
  proto.callProcess = function () {
    const s = state(this);
    if (!s.active) misbehaving('Host called clap_plugin.process() on a deactivated plugin'); // :507
    else if (!s.processing) misbehaving('Host called clap_plugin.process() without calling clap_plugin.start_processing()'); // :513
    return original.callProcess.call(this);
  };
  proto.pluginDestroy = function () {
    if (state(this).active) misbehaving('host forgot to deactivate the plugin before destroying it'); // :294
    return original.pluginDestroy.call(this);
  };
  proto.latency = function () {
    // (the helpers also allow it while activate runs; ClapHost asks only from outside it)
    if (!state(this).active) misbehaving('It is wrong to query the latency before the plugin is activated, because if the plugin doesn\'t know the sample rate, it can\'t know the number of samples of latency.'); // :623
    return original.latency.call(this);
  };
  proto.tail = function () {
    if (!state(this).active) misbehaving('It is wrong to query the tail before the plugin is activated, because if the plugin doesn\'t know the sample rate, it can\'t know the tail length in samples.'); // :640
    return original.tail.call(this);
  };

  return {
    violations,
    stop: () => Object.assign(proto, original),
  };
}
