/*
 * Copyright (c) 2026 Mani Weber
 * SPDX-License-Identifier: MIT
 */

/**
 * A module's imported memory as its binary declares it: its limits and whether it is shared. The JavaScript API names
 * an imported memory but not its limits (the WebCLAP README, "Memory sizes": "browser hosts have to guess") — read
 * from the import section here, a host need not guess. The binary format: the WebAssembly core spec, 5.5.5 (import
 * section) and 5.3.7 (limits: 0x00 min, 0x01 min max, 0x02 min shared, 0x03 min max shared).
 */
export interface MemoryImport {
  module: string;
  name: string;
  initial: number;
  maximum?: number;
  shared: boolean;
}

export function memoryImportOf(bytes: Uint8Array): MemoryImport | null {
  let p = 8;
  const u = (): number => {
    let r = 0;
    let s = 0;
    let x: number;
    do {
      x = bytes[p++];
      r += (x & 0x7f) * 2 ** s;
      s += 7;
    } while (x & 0x80);
    return r;
  };
  const name = (): string => {
    const n = u();
    const s = String.fromCharCode(...bytes.subarray(p, p + n));
    p += n;
    return s;
  };
  const limits = () => {
    const flags = bytes[p++];
    const initial = u();
    const maximum = flags & 1 ? u() : undefined;
    return { initial, maximum, shared: (flags & 2) !== 0 };
  };
  while (p < bytes.length) {
    const id = bytes[p++];
    const size = u();
    const end = p + size;
    if (id === 2) {
      for (let n = u(); n > 0; n--) {
        const module = name();
        const field = name();
        const kind = bytes[p++];
        if (kind === 0) u(); // a function: its type
        else if (kind === 1) {
          p++; // a table: its element type, then its limits
          limits();
        } else if (kind === 2) return { module, name: field, ...limits() };
        else if (kind === 3) p += 2; // a global: its type, mutability
        else return null; // (a kind this reader does not know: no guess)
      }
      return null;
    }
    p = end;
  }
  return null;
}
