/**
 * ro-04-org-tree-registry (epic: mnemosyne-repo-onboarding).
 *
 * Mode A's "where it sits as a whole so that we can build and create our
 * tree and mapping logic" needs a durable, queryable answer, not just a
 * one-off classification printed to stdout by `placement_engine.py`.
 * `placement_engine.py`'s own default write location (`.pHive/epics/
 * ingest-a10ab2c1/inventory/qdrant-placement.yaml`) is epic-scratch, not a
 * permanent home. This module is the canonical, operator-global registry --
 * `~/.mnemosyne/org-tree.yaml` -- mirroring the already-established
 * "operator-global, not per-repo" convention `~/.mnemosyne/level0-rules.md`
 * (layer1/level0.ts's `DEFAULT_LEVEL0_PATH`) already uses, rather than
 * inventing a new home convention (structured-outline.md §2.3).
 *
 * Schema (structured-outline.md §2.3):
 *
 *   # ~/.mnemosyne/org-tree.yaml
 *   entries:
 *     - repo_path: /path/to/mnemosyne
 *       collection: project-mnemosyne
 *       scope_id: mnemosyne
 *       scope: project
 *       org_tree_path: org/project/mnemosyne
 *       needs_override: false
 *       onboarded_at: "2026-08-19T00:00:00Z"
 *
 * `appendOrgTreeEntry` dedupes on `repo_path`, last-write-wins on
 * re-onboard (a repo can be re-onboarded -- collection renamed, scope
 * corrected -- the registry should reflect current placement, not
 * accumulate stale historical entries for the same repo). Both functions
 * read fresh off disk every call, no module-level caching -- mirrors
 * level0.ts's and persona-store-repo-local.ts's own established "read
 * fresh" contract for operator-global state. Concurrent-write safety
 * reuses `layer1/lock.ts`'s existing `withLock` helper around the
 * read-modify-write, the same pattern already proven for
 * `syncHarnessFile`/`writeRepoLocalPersona`.
 *
 * Collision guard (PANT-2993, mnemosyne#46): `collection` and `scope_id`
 * are each owned by one `repo_path`. Two unrelated repos written into the
 * same Qdrant collection (directly, or through a shared scope id, which
 * swarm-memory's `scopes` map resolves to a collection) cross-contaminate
 * with no error and no clean rollback, so `appendOrgTreeEntry` rejects an
 * entry whose `collection` or `scope_id` already belongs to a different
 * `repo_path`, unless the caller opts in to sharing explicitly. The check
 * runs inside the same lock as the write, so two concurrent onboards
 * cannot both claim the same name. `validateOrgTreeEntry` runs the same
 * check up front so `mnemosyne onboard` can fail before it touches
 * anything. Entries written before `scope_id` existed carry no scope id
 * and are only checked on `collection`.
 *
 * Format is YAML, not JSON (persona-store-repo-local.ts's own established
 * convention, direct operator correction: "we define our own yaml") --
 * reuses the `yaml` package already in package.json's dependencies.
 *
 * Story: ro-04-org-tree-registry (epic: mnemosyne-repo-onboarding).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { mnemosyneHome } from '../home.js';
import { parse, stringify } from 'yaml';
import { withLock } from '../layer1/lock.js';

/** `~/.mnemosyne/org-tree.yaml` -- mirrors level0.ts's `DEFAULT_LEVEL0_PATH` convention exactly. */
export const DEFAULT_ORG_TREE_PATH = path.join(mnemosyneHome(), 'org-tree.yaml');

export interface OrgTreeEntry {
  repo_path: string;
  collection: string;
  /**
   * The Mnemosyne scope id the repo writes under (`--scope-id`). Optional:
   * entries written before PANT-2993 don't have it.
   */
  scope_id?: string;
  scope: string;
  org_tree_path: string;
  needs_override: boolean;
  onboarded_at: string;
}

interface OrgTreeFile {
  entries: OrgTreeEntry[];
}

/** Missing file (or malformed/empty content) reads as `{ entries: [] }` -- never throws. */
function readOrgTreeFile(orgTreePath: string): OrgTreeFile {
  if (!existsSync(orgTreePath)) {
    return { entries: [] };
  }
  const raw = readFileSync(orgTreePath, 'utf8');
  const parsed = parse(raw) as OrgTreeFile | null | undefined;
  if (!parsed || !Array.isArray(parsed.entries)) {
    return { entries: [] };
  }
  return parsed;
}

/** Opt-ins for deliberately sharing a collection or scope id across repos. */
export interface OrgTreeSharingOptions {
  /** Allow `collection` to match an entry for a different `repo_path`. */
  allowSharedCollection?: boolean;
  /** Allow `scope_id` to match an entry for a different `repo_path`. */
  allowSharedScopeId?: boolean;
}

/** One existing entry that already claims a collection or scope id the candidate wants. */
export interface OrgTreeConflict {
  field: 'collection' | 'scope_id';
  value: string;
  repo_path: string;
}

/** Thrown when an entry would share a collection or scope id with another repo without opting in. */
export class OrgTreeCollisionError extends Error {
  readonly conflicts: OrgTreeConflict[];

  constructor(candidate: Pick<OrgTreeEntry, 'repo_path'>, conflicts: OrgTreeConflict[]) {
    const lines = conflicts.map((c) => {
      const flag = c.field === 'collection' ? '--allow-shared-collection' : '--allow-shared-scope-id';
      return `  ${c.field} '${c.value}' is already registered to ${c.repo_path} (pass ${flag} to share it deliberately)`;
    });
    super(
      `refusing to register ${candidate.repo_path}: it would share Qdrant storage with another onboarded repo, ` +
        `and memories written by either repo would land in the same collection with no way to separate them.\n` +
        lines.join('\n'),
    );
    this.name = 'OrgTreeCollisionError';
    this.conflicts = conflicts;
  }
}

/**
 * Every entry in `entries` for a DIFFERENT `repo_path` that already claims
 * `candidate`'s `collection` or `scope_id`, minus the kinds of sharing
 * `options` allows. The candidate's own repo_path never conflicts with
 * itself (re-onboarding the same repo is a replace, not a collision).
 */
export function findOrgTreeConflicts(
  entries: readonly OrgTreeEntry[],
  candidate: Pick<OrgTreeEntry, 'repo_path' | 'collection' | 'scope_id'>,
  options: OrgTreeSharingOptions = {},
): OrgTreeConflict[] {
  const conflicts: OrgTreeConflict[] = [];
  for (const existing of entries) {
    if (existing.repo_path === candidate.repo_path) continue;
    if (!options.allowSharedCollection && existing.collection === candidate.collection) {
      conflicts.push({ field: 'collection', value: candidate.collection, repo_path: existing.repo_path });
    }
    if (
      !options.allowSharedScopeId &&
      candidate.scope_id !== undefined &&
      existing.scope_id !== undefined &&
      existing.scope_id === candidate.scope_id
    ) {
      conflicts.push({ field: 'scope_id', value: candidate.scope_id, repo_path: existing.repo_path });
    }
  }
  return conflicts;
}

/**
 * Throws `OrgTreeCollisionError` if `candidate` would collide with the
 * registry at `orgTreePath` (see `findOrgTreeConflicts`). Read-only: lets
 * `mnemosyne onboard` fail before it creates a collection or writes any
 * repo files. `appendOrgTreeEntry` repeats the check under its lock.
 */
export function validateOrgTreeEntry(
  candidate: Pick<OrgTreeEntry, 'repo_path' | 'collection' | 'scope_id'>,
  options: OrgTreeSharingOptions = {},
  orgTreePath: string = DEFAULT_ORG_TREE_PATH,
): void {
  const conflicts = findOrgTreeConflicts(readOrgTreeFile(orgTreePath).entries, candidate, options);
  if (conflicts.length > 0) {
    throw new OrgTreeCollisionError(candidate, conflicts);
  }
}

/**
 * Writes `entry` into the registry at `orgTreePath` (default
 * `DEFAULT_ORG_TREE_PATH`), deduped on `repo_path`: an existing entry for
 * the same `repo_path` is replaced in place (same array position, not
 * moved to the end and not duplicated); a new `repo_path` is appended.
 * Every other existing entry is left byte-for-byte untouched -- the
 * read-modify-write only ever rewrites the one changed (or newly added)
 * entry's own object, so re-serializing the whole file reproduces every
 * other entry's YAML text identically.
 *
 * The read-modify-write is wrapped in `withLock` (layer1/lock.ts) around
 * the shared `orgTreePath`, mirroring `writeRepoLocalPersona`'s own
 * TOCTOU-safe pattern -- two concurrent `appendOrgTreeEntry` calls (e.g.
 * two repos being onboarded at once) serialize rather than racing a lost
 * update.
 *
 * Throws `OrgTreeCollisionError` (and writes nothing) when `entry`'s
 * `collection` or `scope_id` already belongs to a different `repo_path`,
 * unless `options` allows that kind of sharing.
 */
export function appendOrgTreeEntry(
  entry: OrgTreeEntry,
  orgTreePath: string = DEFAULT_ORG_TREE_PATH,
  options: OrgTreeSharingOptions = {},
): void {
  // The lock file lives alongside orgTreePath, so its directory must exist before we can even
  // attempt to acquire the lock -- create it up front, outside the locked section (mirrors
  // writeRepoLocalPersona's own ordering, persona-store-repo-local.ts).
  mkdirSync(path.dirname(orgTreePath), { recursive: true });
  withLock(orgTreePath, () => {
    const file = readOrgTreeFile(orgTreePath);
    const conflicts = findOrgTreeConflicts(file.entries, entry, options);
    if (conflicts.length > 0) {
      throw new OrgTreeCollisionError(entry, conflicts);
    }
    const existingIndex = file.entries.findIndex((existing) => existing.repo_path === entry.repo_path);
    const entries =
      existingIndex === -1
        ? [...file.entries, entry]
        : file.entries.map((existing, i) => (i === existingIndex ? entry : existing));
    writeFileSync(orgTreePath, stringify({ entries } satisfies OrgTreeFile), 'utf8');
  });
}

/**
 * Reads every entry back from the registry at `orgTreePath` (default
 * `DEFAULT_ORG_TREE_PATH`), fresh off disk (never cached). A machine with
 * no org-tree.yaml at all returns an empty array, never throws --
 * mirrors `listRepoLocalPersonas`' own missing-directory-is-not-an-error
 * contract (persona-store-repo-local.ts).
 */
export function listOrgTreeEntries(orgTreePath: string = DEFAULT_ORG_TREE_PATH): OrgTreeEntry[] {
  return readOrgTreeFile(orgTreePath).entries;
}
