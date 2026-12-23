import type { ManifestEntry } from '../api.js';

export interface KeyRename {
  /** Manifest entry id: `<document>#<artboard's place in it>`. */
  id: string;
  oldKey: string;
  newKey: string;
}

export interface PreviousKeyOrphansInput {
  manifest: ManifestEntry[];
  /** Set of canonical disk paths currently emitted by the live manifest. */
  remoteDiskPaths: Set<string>;
  /** Resolve a manifest key (e.g. `tiles/grass`) to its on-disk PNG path. */
  resolveDiskPath: (key: string) => string;
  /** Existence check, injectable for tests. */
  fileExists: (path: string) => boolean;
  /** The document whose file stands at a key, as far as the CLI knows. */
  holderOf?: (key: string) => string | undefined;
}

export interface PreviousKeyOrphansResult {
  /** Disk paths to prune. */
  orphanPaths: string[];
  /** Rename hints to surface to the user. */
  renames: KeyRename[];
}

/**
 * Walk each manifest entry's `previous_keys`, emit orphan paths + rename
 * hints for prior composite keys whose PNGs still exist on disk and are
 * NOT shadowed by a live manifest entry.
 *
 * Pure / side-effect-free — file existence + path resolution are injected
 * so this is unit-testable without touching the real filesystem.
 *
 * The same `previous_keys` array is repeated on every entry from a given
 * row; the `(id|prevKey)` signature set keeps the work idempotent.
 */
export function computePreviousKeyOrphans(
  input: PreviousKeyOrphansInput,
): PreviousKeyOrphansResult {
  const { manifest, remoteDiskPaths, resolveDiskPath, fileExists, holderOf } = input;
  const orphans = new Set<string>();
  const renames: KeyRename[] = [];
  const seen = new Set<string>();

  for (const entry of manifest) {
    if (!entry.previous_keys || entry.previous_keys.length === 0) continue;
    for (const prevKey of entry.previous_keys) {
      if (prevKey === entry.key) continue;
      const sig = `${entry.id}|${prevKey}`;
      if (seen.has(sig)) continue;
      seen.add(sig);

      const prevPath = resolveDiskPath(prevKey);
      // Skip when another live entry owns the old path (e.g. the "old" name
      // is still actively used by a different row in the same project).
      if (remoteDiskPaths.has(prevPath)) continue;
      // An incremental manifest lists only what changed, so a sprite that took
      // the old name over may not be in it.
      const holder = holderOf?.(prevKey);
      if (holder && holder !== entry.asset_id) continue;
      if (!fileExists(prevPath)) continue;
      orphans.add(prevPath);
      if (!renames.some((r) => r.id === entry.id && r.oldKey === prevKey)) {
        renames.push({ id: entry.id, oldKey: prevKey, newKey: entry.key });
      }
    }
  }

  return { orphanPaths: [...orphans], renames };
}

/**
 * One new name for each old one. A document's earlier names come on every one
 * of its artboards, so the artboard that kept its own name in a renamed file or
 * folder goes first, then the order given.
 */
export function onePerOldKey(renames: readonly KeyRename[]): KeyRename[] {
  const ownName = (key: string) => key.slice(key.lastIndexOf('/') + 1);
  const byOldKey = new Map<string, KeyRename>();
  for (const r of [...renames.filter((x) => ownName(x.oldKey) === ownName(x.newKey)), ...renames]) {
    if (!byOldKey.has(r.oldKey)) byOldKey.set(r.oldKey, r);
  }
  return [...byOldKey.values()];
}

export interface FindRenamesInput {
  manifest: readonly ManifestEntry[];
  /** Entry id → key, from the last sync. */
  previousAssets: Readonly<Record<string, string>>;
  /** Key → document, for every entry of this manifest, selected or not. */
  docByKey: ReadonlyMap<string, string | undefined>;
  /** The document whose file stands at a key, as far as the CLI knows. */
  holderOf: (key: string) => string | undefined;
}

/**
 * Sprites the last sync wrote under another key. The id alone does not make a
 * rename: it is the artboard's place in its document and moves on when one is
 * added or removed in front of it. A name the document still uses was not
 * renamed, nor was one that has been written for another document since.
 */
export function findRenames({ manifest, previousAssets, docByKey, holderOf }: FindRenamesInput): KeyRename[] {
  const written = new Set(Object.values(previousAssets));
  const found: KeyRename[] = [];
  const add = (entry: ManifestEntry, oldKey: string | undefined) => {
    if (!oldKey || oldKey === entry.key) return;
    const holder = holderOf(oldKey);
    const sameDoc = holder === entry.asset_id;
    if (docByKey.has(oldKey) ? sameDoc : holder && !sameDoc) return;
    found.push({ id: entry.id, oldKey, newKey: entry.key });
  };
  for (const entry of manifest) add(entry, previousAssets[entry.id]);
  for (const entry of manifest) {
    for (const key of entry.previous_keys ?? []) if (written.has(key)) add(entry, key);
  }
  return onePerOldKey(found);
}
