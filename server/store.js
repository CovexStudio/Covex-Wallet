// store.js - the licensing service's tiny persistent store: address -> current license.
//
// One JSON file, written atomically (temp + rename) so a crash never leaves a half-written
// record. Volume is low (paid users only), so a file is honest and dependency-free; swap for
// sqlite later behind this same interface if it ever grows. Keyed by the wallet's deploy address,
// because a license is bound to exactly one address (entitlement.js enforces that on verify).

import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs';
import path from 'node:path';

export function createStore(filePath) {
  const dir = path.dirname(filePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

  function readAll() {
    if (!existsSync(filePath)) return {};
    try {
      return JSON.parse(readFileSync(filePath, 'utf8')) || {};
    } catch {
      // A corrupt store must never silently drop paid licenses: fail loud.
      throw new Error(`license store at ${filePath} is not valid JSON`);
    }
  }

  function writeAll(obj) {
    const tmp = `${filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(obj, null, 2));
    renameSync(tmp, filePath); // atomic on the same filesystem
  }

  return {
    get(address) {
      return readAll()[address] || null;
    },
    /** Upsert, but never REPLACE a later-expiring license with an earlier one (idempotent retries
     *  and out-of-order rails must not shorten a paid user's access). */
    put(address, record) {
      const all = readAll();
      const prev = all[address];
      if (prev && Number(prev.until) >= Number(record.until)) return prev;
      all[address] = record;
      writeAll(all);
      return record;
    },
    all: readAll,
  };
}
