// home.ts — PANT-2174 (mnemosyne#75): the instance home directory.
//
// MNEMOSYNE_HOME (set by `--home` on src/server.mjs, or by the operator)
// isolates one Mnemosyne instance: every per-instance store below lives under
// it. Unset, the historical defaults are unchanged (~/.mnemosyne for the
// persona/Level-0/org-tree stores, ~/.claude/hive for the hive-memory layer).
//
// Read when the importing module loads; src/server.mjs sets the env before it
// loads any TypeScript module.

import { homedir } from 'node:os';
import path from 'node:path';

/** The explicit instance home, or null when none is set. */
export function instanceHome(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.MNEMOSYNE_HOME?.trim();
  return raw ? path.resolve(raw) : null;
}

/** Root of the persona / Level-0 / org-tree stores: MNEMOSYNE_HOME, else ~/.mnemosyne. */
export function mnemosyneHome(env: NodeJS.ProcessEnv = process.env): string {
  return instanceHome(env) ?? path.join(homedir(), '.mnemosyne');
}

/** Root of the hive-memory layer's stores: <MNEMOSYNE_HOME>/hive, else ~/.claude/hive. */
export function hiveHome(env: NodeJS.ProcessEnv = process.env): string {
  const home = instanceHome(env);
  return home ? path.join(home, 'hive') : path.join(homedir(), '.claude', 'hive');
}
