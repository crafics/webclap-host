/*
 * Copyright (c) 2026 Mani Weber
 * SPDX-License-Identifier: MIT
 */

/**
 * WASI preview1 (`wasi_snapshot_preview1`) as the WebCLAP README asks of a host "where possible": logging through the
 * pre-opened handles 1 and 2, the clock, random numbers, the bundle as a pre-opened directory; everything else an error
 * code (ENOSYS), never a trap. The signatures, constants and struct layouts are wasi-libc's
 * (libc-bottom-half/headers/public/wasi/wasip1.h); each function names its declaration there.
 *
 * Not offered (yet): opening files (path_open) — no WCLAP met so far imports it; a plugin that does gets ENOSYS.
 * Threads (wasi's thread-spawn) are refused at load, by the host.
 */
import { utf8Decode, utf8Encode } from './utf8.js';

const ERRNO = { SUCCESS: 0, BADF: 8, INVAL: 28, NOSYS: 52, SPIPE: 70 };
const FILETYPE = { CHARACTER_DEVICE: 2, DIRECTORY: 3 };
const RIGHTS = { FD_READ: 1n << 1n, FD_WRITE: 1n << 6n };
const CLOCK = { REALTIME: 0, MONOTONIC: 1 };
/** The pre-opened directory: the first descriptor after stdin, stdout, stderr. */
const PREOPEN = 3;
/** CLAP's log severities (ext/log.h) for what a plugin writes to stdout and stderr. */
const LOG = { INFO: 1, ERROR: 3 };

export interface WasiOptions {
  /** The module's memory, once it is there (the imports are made before the instance). */
  memory: () => WebAssembly.Memory;
  /** The bundle's path in the file system — what clap_entry.init is given (WebCLAP README). */
  bundle: string;
  /** A line the plugin wrote to stdout (CLAP_LOG_INFO) or stderr (CLAP_LOG_ERROR). */
  log: (severity: number, message: string) => void;
}

/** The functions for the module's `wasi_snapshot_preview1` imports, by name; a name not below answers ENOSYS. */
export function wasiImports(names: string[], o: WasiOptions): Record<string, (...a: any[]) => number | void> {
  const view = () => new DataView(o.memory().buffer);
  const bytes = () => new Uint8Array(o.memory().buffer);
  const bundle = utf8Encode(o.bundle);
  const pending: Record<number, number[]> = { 1: [], 2: [] };
  const flush = (fd: 1 | 2) => {
    const line = pending[fd];
    pending[fd] = [];
    o.log(fd === 1 ? LOG.INFO : LOG.ERROR, utf8Decode(Uint8Array.from(line)));
  };
  const known: Record<string, (...a: any[]) => number | void> = {
    // environ_sizes_get(size_t *count, size_t *buf_size): no environment
    environ_sizes_get: (count: number, size: number) => {
      view().setUint32(count, 0, true);
      view().setUint32(size, 0, true);
      return ERRNO.SUCCESS;
    },
    // environ_get(uint8_t **environ, uint8_t *environ_buf): nothing to write
    environ_get: () => ERRNO.SUCCESS,
    // clock_time_get(clockid id, timestamp precision, timestamp *time): nanoseconds
    clock_time_get: (id: number, _precision: bigint, time: number) => {
      const ms = id === CLOCK.REALTIME ? Date.now() : id === CLOCK.MONOTONIC ? (globalThis.performance?.now() ?? Date.now()) : NaN;
      if (Number.isNaN(ms)) return ERRNO.INVAL;
      view().setBigUint64(time, BigInt(Math.round(ms * 1e6)), true);
      return ERRNO.SUCCESS;
    },
    // random_get(uint8_t *buf, size_t len)
    random_get: (buf: number, len: number) => {
      const out = bytes().subarray(buf, buf + len);
      // (getRandomValues takes no view of shared memory, and at most 65536 bytes a call)
      const tmp = new Uint8Array(Math.min(len, 65536));
      for (let at = 0; at < len; at += tmp.length) {
        const part = tmp.subarray(0, Math.min(tmp.length, len - at));
        if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(part);
        else for (let i = 0; i < part.length; i++) part[i] = (Math.random() * 256) | 0;
        out.set(part, at);
      }
      return ERRNO.SUCCESS;
    },
    // fd_write(fd, const ciovec *iovs, size_t iovs_len, size_t *nwritten): stdout and stderr, by line, to the log
    fd_write: (fd: number, iovs: number, n: number, written: number) => {
      if (fd !== 1 && fd !== 2) return ERRNO.BADF;
      const d = view();
      const b = bytes();
      let total = 0;
      for (let i = 0; i < n; i++) {
        const at = d.getUint32(iovs + 8 * i, true);
        const len = d.getUint32(iovs + 8 * i + 4, true);
        for (let k = 0; k < len; k++) {
          const c = b[at + k];
          if (c === 10) flush(fd);
          else pending[fd].push(c);
        }
        total += len;
      }
      d.setUint32(written, total, true);
      return ERRNO.SUCCESS;
    },
    // fd_read(fd, const iovec *iovs, size_t iovs_len, size_t *nread): stdin is empty
    fd_read: (fd: number, _iovs: number, _n: number, read: number) => {
      if (fd !== 0) return ERRNO.BADF;
      view().setUint32(read, 0, true);
      return ERRNO.SUCCESS;
    },
    // fd_seek(fd, filedelta offset, whence, filesize *newoffset): the standard handles are pipes
    fd_seek: (fd: number) => (fd <= 2 ? ERRNO.SPIPE : ERRNO.BADF),
    // fd_close(fd)
    fd_close: (fd: number) => (fd <= PREOPEN ? ERRNO.SUCCESS : ERRNO.BADF),
    // fd_fdstat_get(fd, fdstat *stat): 24 bytes — filetype @0, flags @2, rights_base @8, rights_inheriting @16
    fd_fdstat_get: (fd: number, stat: number) => {
      if (fd > PREOPEN) return ERRNO.BADF;
      const d = view();
      new Uint8Array(o.memory().buffer, stat, 24).fill(0);
      d.setUint8(stat, fd === PREOPEN ? FILETYPE.DIRECTORY : FILETYPE.CHARACTER_DEVICE);
      d.setBigUint64(stat + 8, fd === 0 ? RIGHTS.FD_READ : fd === PREOPEN ? 0n : RIGHTS.FD_WRITE, true);
      return ERRNO.SUCCESS;
    },
    // fd_prestat_get(fd, prestat *buf): 8 bytes — tag @0 (0: a directory), pr_name_len @4; BADF ends the list
    fd_prestat_get: (fd: number, buf: number) => {
      if (fd !== PREOPEN) return ERRNO.BADF;
      const d = view();
      d.setUint8(buf, 0);
      d.setUint32(buf + 4, bundle.length, true);
      return ERRNO.SUCCESS;
    },
    // fd_prestat_dir_name(fd, uint8_t *path, size_t path_len)
    fd_prestat_dir_name: (fd: number, path: number, len: number) => {
      if (fd !== PREOPEN) return ERRNO.BADF;
      if (len < bundle.length) return ERRNO.INVAL;
      bytes().set(bundle, path);
      return ERRNO.SUCCESS;
    },
    // sched_yield(): one thread, nothing to yield to
    sched_yield: () => ERRNO.SUCCESS,
    // proc_exit(exitcode): the plugin ended its own process — an error to whoever called into it
    proc_exit: (code: number) => {
      throw new Error(`the plugin called proc_exit(${code})`);
    },
  };
  return Object.fromEntries(names.map((n) => [n, known[n] ?? (() => ERRNO.NOSYS)]));
}
