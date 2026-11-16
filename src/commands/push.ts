/**
 * `magicpixel push` — disk → MagicPixel (the Unity → MagicPixel half of
 * two-way sync).
 *
 * Walks `outDir` plus the `connect` working set (original game PNGs), hashes
 * every PNG, and sends the ones that changed (or are brand new on disk) to
 * `POST /api/public/integration/ingest`.
 */

import kleur from 'kleur';
import { icon, progressBar, shortenPath, spinner as makeSpinner, ui, visibleWidth } from '../util/ui.js';
import { mkdir, readFile, rename } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';

import { loadConfig, loadState, saveState, resetStateIfProjectChanged, PROJECT_CHANGED_MESSAGE, type MagicPixelConfig, type SyncState, type SyncedSprite } from '../config.js';
import { ensureEngineConnect, unwatchedHiddenFolders } from '../util/engineConnect.js';
import { PUSH_BATCH_SIZE, pushSpritesAdaptive, fetchManifestPage, getLastProjectInfo, type PushResult, type PushSprite } from '../api.js';
import { hashFile } from '../util/hash.js';
import { createLimit } from '../util/limit.js';
import { assetDiskPathFromKey, walkOutDirPngs } from '../util/paths.js';
import { applyDiskFingerprints, indexSyncedBySourceRel, planPush, resolveSyncedKey, type PushCandidate } from '../util/pushPlan.js';
import { cmd } from '../util/invoke.js';
import { detectProjectKind, isEngineKind } from '../util/framework.js';
import { indexGamePngs, matchConnectGlobs, countingSpritesText, type GameIndex } from '../util/gameScan.js';
import { collectSourceRelMap, remapAbsToCloudKeys } from '../util/syncPath.js';
import { assertSafeIoPath } from '../util/security.js';

/** Parallel hashing / path checks — enough to saturate disk, low enough to stay polite. */
const PUSH_SCAN_CONCURRENCY = 8;

/** Paths already verified this process; hashFile still refuses a later symlink swap. */
const verifiedIoPaths = new Set<string>();

export interface PushOpts {
  dryRun?: boolean;
  flatten?: boolean;
  /** Suppress spinners and the "nothing to push" line (watch / nested sync). */
  quiet?: boolean;
  /** Skip a second game-tree walk when the caller already indexed. */
  gameIndex?: GameIndex;
  /** Watch-mode status line (hash progress). Ignored when a spinner is shown. */
  onStatus?: (msg: string) => void;
  /** Called from sync; suppress warnings the outer command already owns. */
  nestedSync?: boolean;
  /** Dual edits protected by the outer sync; direct push can resolve them. */
  excludeKeys?: ReadonlySet<string>;
  /** "My local copy wins": re-send refused sprites with the live cloud sha. */
  force?: boolean;
  /** With `force`: also replace files last saved in the MagicPixel editor. */
  overwriteEditorChanges?: boolean;
  /** Folder resync: every matching local file overwrites its MagicPixel copy. */
  replace?: boolean;
  /** Only consider these keys (folder resync scope). */
  keyFilter?: (key: string) => boolean;
}

/** A local sprite that did not reach MagicPixel, with a one-line reason. */
export interface PushIssue {
  key: string;
  text: string;
}

export interface PushSummary {
  created: number;
  updated: number;
  unchanged: number;
  conflict: number;
  error: number;
  imported: number;
  /** Library files that now mirror a local file in scope (resync prune keep-list). */
  keptAssetIds: string[];
  /** Local sprites in scope (after keyFilter). */
  scanned: number;
  /** Sprites skipped or refused — surfaced by `sync`/`sync --watch`, which run push quietly. */
  issues: PushIssue[];
  /** Keys refused because the MagicPixel artboard has several layers (needs `--flatten`). */
  needsFlatten?: string[];
  /** The game index this run scanned, so a follow-up sync needn't walk again. */
  gameIndex?: GameIndex;
}

/** Plain-language skip reasons for the quiet (nested-in-sync) push path. */
export function skipIssues(
  legacy: readonly { key: string }[],
  flattenBlocked: readonly { key: string; layers?: number }[],
): PushIssue[] {
  return [
    ...legacy.map((a) => ({
      key: a.key,
      text: 'MagicPixel file is a legacy single image — open it in MagicPixel and save once, then sync again.',
    })),
    ...flattenBlocked.map((a) => ({
      key: a.key,
      text: `MagicPixel artboard has ${a.layers ?? 'several'} layers — run \`${cmd('push')} --flatten\` to replace it with your file.`,
    })),
  ];
}

export async function pushCommand(opts: PushOpts = {}): Promise<void> {
  await runPush(opts);
}

/**
 * Scan local PNGs and upload new/changed ones into the MagicPixel library.
 * Used by `magicpixel push` and by `sync` (so a committed `connect` working
 * set is ingested without a second command).
 */
export async function runPush(opts: PushOpts = {}): Promise<PushSummary> {
  const config = await ensureEngineConnect(await loadConfig(), process.cwd(), !opts.dryRun);
  const state = await loadState();
  // Standalone push has no manifest yet — one tiny page tells us which project
  // this key writes to, so a record from another account can't skip everything.
  if (!opts.nestedSync && Object.keys(state.synced ?? {}).length > 0) {
    const page = await fetchManifestPage({ config, limit: 1 });
    if (resetStateIfProjectChanged(state, getLastProjectInfo()?.id, page.items.length === 0)) {
      if (!opts.dryRun) await saveState(state);
      if (!opts.quiet) console.log(ui.warn(`${PROJECT_CHANGED_MESSAGE}`));
    }
  }
  return runPushWith(config, state, opts);
}

export async function runPushWith(
  config: MagicPixelConfig,
  state: SyncState,
  opts: PushOpts = {},
): Promise<PushSummary> {
  const quiet = opts.quiet === true;
  if (opts.replace) opts = { ...opts, flatten: true };
  const empty: PushSummary = {
    created: 0, updated: 0, unchanged: 0, conflict: 0, error: 0, imported: 0, keptAssetIds: [], scanned: 0, issues: [],
  };

  const spinner = quiet ? null : makeSpinner(countingSpritesText(0)).start();
  const kind = await detectProjectKind();
  const index = opts.gameIndex
    ?? (isEngineKind(kind)
      ? await indexGamePngs(kind, process.cwd(), config.outDir, {
          onProgress: spinner ? (p) => { spinner.text = countingSpritesText(p); } : undefined,
        })
      : { files: [] });
  const matched = matchConnectGlobs(index, config.connect ?? [], config.exclude);
  const sourceByKey = collectSourceRelMap(matched.entries, state.synced);
  if (!quiet) {
    const watched = new Set(matched.entries.map((e) => e.key));
    for (const [folder, n] of unwatchedHiddenFolders(index.files, watched, config.exclude ?? []).slice(0, 5)) {
      console.log(ui.warn(`${n.toLocaleString('en-US')} PNGs in ${folder} aren't watched.`));
      console.log(ui.fix(`${cmd('connect')} '${folder}/**'`));
    }
  }

  const disk = await walkOutDirPngs(config.outDir);
  const absByKey = new Map(disk.map((a) => [a.key, a.abs]));
  const entryByKey = new Map(matched.entries.map((e) => [e.key, e]));
  for (const e of matched.entries) {
    absByKey.set(e.key, e.abs);
  }
  remapAbsToCloudKeys(absByKey, matched.entries, state.synced);
  const entryBySourceRel = new Map(matched.entries.map((e) => [e.sourceRel, e]));
  for (const [k, rel] of sourceByKey) {
    const e = entryBySourceRel.get(rel);
    if (e) entryByKey.set(k, e);
  }

  const candidates: PushCandidate[] = [];
  const cwdAbs = resolve(process.cwd());
  let skippedUnsafe = 0;
  const knownSynced = state.synced ?? {};
  const byRel = indexSyncedBySourceRel(knownSynced);
  const scan = createLimit(PUSH_SCAN_CONCURRENCY);
  const toHash = [...absByKey.entries()];
  let hashed = 0;
  const reportHash = () => {
    hashed++;
    const line = `Checking your game files  ${progressBar(hashed, toHash.length)}`;
    if (spinner) spinner.text = line;
    else if (opts.onStatus && (hashed === 1 || hashed === toHash.length || hashed % 25 === 0)) {
      opts.onStatus(`${icon('work')} ${line}`);
    }
  };
  await Promise.all(
    toHash.map(([key, abs]) =>
      scan(async () => {
        try {
          if (!verifiedIoPaths.has(abs)) {
            await assertSafeIoPath(abs, cwdAbs);
            verifiedIoPaths.add(abs);
          }
        } catch {
          skippedUnsafe++;
          reportHash();
          return;
        }
        const entry = entryByKey.get(key);
        const sourceRel = entry?.sourceRel ?? sourceByKey.get(key);
        const stateKey = resolveSyncedKey({ key, sourceRel }, knownSynced, byRel);
        const known = stateKey ? knownSynced[stateKey] : undefined;
        const hint =
          known?.diskSha256 && known.diskMtimeMs != null && known.diskSize != null
            ? { sha256: known.diskSha256, mtimeMs: known.diskMtimeMs, size: known.diskSize }
            : undefined;
        const hashedFile = await hashFile(abs, hint);
        if (!hashedFile) {
          reportHash();
          return;
        }
        const segments = entry
          ? entry.adoptRel.replace(/\.png$/i, '').split('/')
          : key.split('/');
        if (opts.excludeKeys?.has(key) || (opts.keyFilter && !opts.keyFilter(key))) {
          reportHash();
          return;
        }
        candidates.push({
          key,
          segments,
          diskSha256: hashedFile.sha256,
          ...(sourceRel ? { sourceRel } : {}),
          diskMtimeMs: hashedFile.mtimeMs,
          diskSize: hashedFile.size,
        });
        reportHash();
      }),
    ),
  );

  const folderTreeKeys = new Set(matched.entries.map((e) => e.key));
  for (const k of absByKey.keys()) {
    if (sourceByKey.has(k)) folderTreeKeys.add(k);
  }
  const actions = planPush(candidates, state.synced, {
    flatten: opts.flatten,
    folderTreeKeys,
    replace: opts.replace,
    skipRefused: opts.nestedSync === true && !opts.force,
  });
  const refused = actions.filter((a) => a.kind === 'refused');
  const skipped = actions.filter((a) => a.kind === 'skip' && a.reason !== 'legacy').length;
  const legacy = actions.filter((a) => a.kind === 'skip' && a.reason === 'legacy');
  const flattenBlocked = actions.filter((a) => a.kind === 'needs-flatten');
  const sendable = actions.filter((a) => a.kind === 'update' || a.kind === 'adopt');
  const preIssues = [
    ...skipIssues(
      legacy,
      flattenBlocked.map((a) => ({ key: a.key, ...('layers' in a && typeof a.layers === 'number' ? { layers: a.layers } : {}) })),
    ),
    ...refused.map((a) => ({ key: a.key, text: refusalHint('reason' in a ? a.reason : undefined) })),
  ];
  spinner?.succeed(
    `Local sprites: ${candidates.length} · to push ${sendable.length} · unchanged ${skipped}` +
      (matched.entries.length ? ` · connected ${matched.entries.length}` : ''),
  );

  if (skippedUnsafe > 0 && !quiet) {
    console.log(
      kleur.yellow(
        `! skipped ${skippedUnsafe} path${skippedUnsafe === 1 ? '' : 's'} that were not regular files inside the project.`,
      ),
    );
  }
  if (legacy.length > 0 && !quiet) {
    console.log();
    console.log(
      kleur.yellow(
        `! ${legacy.length} sprite${legacy.length === 1 ? '' : 's'} came from a legacy single-image file — skipped.`,
      ),
    );
    console.log(ui.fixText(`open the file in MagicPixel and save it once, then re-run \`${cmd('sync')}\`.`));
  }

  if (flattenBlocked.length > 0 && !quiet) {
    console.log();
    console.log(
      kleur.yellow(
        `! ${flattenBlocked.length} sprite${flattenBlocked.length === 1 ? '' : 's'} would flatten a multi-layer artboard — skipped.`,
      ),
    );
    for (const a of flattenBlocked.slice(0, 10)) {
      console.log(kleur.dim(`    ${a.key} (${'layers' in a ? a.layers : '?'} layers)`));
    }
    console.log(ui.fixText('re-run with --flatten to replace them with the flat disk image.'));
  }

  if (sendable.length === 0) {
    await persistDiskFingerprints(state, candidates);
    if (!quiet) console.log(ui.ok('nothing to push.'));
    return {
      ...empty, imported: matched.entries.length, unchanged: skipped,
      keptAssetIds: collectKeptAssetIds(candidates, state.synced ?? {}, []), scanned: candidates.length,
      issues: preIssues, needsFlatten: flattenBlocked.map((a) => a.key), gameIndex: index,
    };
  }

  if (opts.dryRun) {
    if (!quiet) {
      console.log();
      for (const a of sendable) {
        const verb = a.kind === 'update' ? kleur.yellow('~') : kleur.green('+');
        console.log(`  ${verb} ${a.key}${a.kind === 'adopt' ? kleur.dim(' (new)') : ''}`);
      }
      console.log(kleur.dim('--dry-run: nothing sent.'));
    }
    return {
      ...empty, imported: matched.entries.length,
      keptAssetIds: collectKeptAssetIds(candidates, state.synced ?? {}, []), scanned: candidates.length,
      issues: preIssues, needsFlatten: flattenBlocked.map((a) => a.key), gameIndex: index,
    };
  }

  const outRoot = resolve(process.cwd(), config.outDir);
  const shaByKey = new Map(candidates.map((c) => [c.key, c.diskSha256]));
  const fpByKey = new Map(candidates.map((c) => [c.key, c]));
  const sprites: PushSprite[] = [];
  for (const a of sendable) {
    const abs = absByKey.get(a.key);
    if (!abs) continue;
    await assertSafeIoPath(abs, cwdAbs);
    const pngBase64 = (await readFile(abs)).toString('base64');
    const diskSha256 = shaByKey.get(a.key)!;
    if (a.kind === 'update') {
      sprites.push({
        key: a.key,
        pngBase64,
        diskSha256,
        assetId: a.assetId,
        layerIdx: a.layerIdx,
        baseSha256: a.baseSha256,
        ...(a.baseUpdatedAt ? { baseUpdatedAt: a.baseUpdatedAt } : {}),
        flatten: opts.flatten === true,
        ...(opts.replace ? { replace: true } : {}),
      });
    } else if (a.kind === 'adopt') {
      sprites.push({
        key: a.key, pngBase64, diskSha256, path: a.path, pathNames: a.pathNames, name: a.name,
        ...(opts.replace ? { replace: true } : {}),
      });
    }
  }

  const progress = quiet ? null : makeSpinner(`Uploading  ${progressBar(0, sprites.length)}`).start();
  opts.onStatus?.(`${icon('up')} Uploading ${sprites.length.toLocaleString('en-US')} sprite${sprites.length === 1 ? '' : 's'}…`);
  const results: PushResult[] = [];
  let synced: Record<string, SyncedSprite> = { ...(state.synced ?? {}) };
  try {
    for (let i = 0; i < sprites.length; i += PUSH_BATCH_SIZE) {
      const batch = sprites.slice(i, i + PUSH_BATCH_SIZE);
      const batchResults = await pushSpritesAdaptive(batch);
      results.push(...batchResults);
      synced = await commitPushResults({
        synced,
        batchResults,
        candidates,
        sourceByKey,
        shaByKey,
        fpByKey,
        outDir: config.outDir,
      });
      await saveState({ ...state, synced });
      const doneN = Math.min(i + batch.length, sprites.length);
      const last = batch[batch.length - 1];
      const where = last ? fpByKey.get(last.key)?.sourceRel ?? last.key : '';
      if (progress) {
        const head = `Uploading  ${progressBar(doneN, sprites.length)}  `;
        progress.text = head + kleur.dim(shortenPath(where, (process.stdout.columns ?? 80) - visibleWidth(head) - 4));
      } else opts.onStatus?.(`${icon('up')} Uploading ${doneN}/${sprites.length} ${shortenPath(where, 60)}…`);
    }
  } catch (e) {
    progress?.fail(`Push stopped after ${results.length}/${sprites.length}. ${(e as Error).message}`);
    if (results.length > 0) await saveState({ ...state, synced });
    throw e;
  }

  const spriteByKey = new Map(sprites.map((s) => [s.key, s]));
  if (opts.force) {
    // Two rounds at most: an adopt-shaped or hash-less refusal comes back
    // without a live sha, and the retry as an update is what makes the server
    // composite the artboard and report one.
    for (let round = 0; round < 2; round++) {
      const retry = forcedRetrySprites(results, spriteByKey, opts.flatten === true, opts.overwriteEditorChanges === true);
      if (retry.length === 0) break;
      const retryResults = await pushSpritesAdaptive(retry);
      synced = await commitPushResults({
        synced,
        batchResults: retryResults,
        candidates,
        sourceByKey,
        shaByKey,
        fpByKey,
        outDir: config.outDir,
      });
      await saveState({ ...state, synced });
      replaceResultsByKey(results, retryResults);
      if (retryResults.every((r) => r.status === 'conflict' && !r.sha256)) break;
    }
  }

  // An artboard deleted in MagicPixel: forget the dead link and send the file
  // again as new, the way a file new on disk goes up, so the watcher never
  // stops to ask for a `sync` it can do itself.
  const goneCandidates = goneArtboardCandidates(results, candidates);
  if (goneCandidates.length > 0) {
    const byRel = indexSyncedBySourceRel(synced);
    for (const c of goneCandidates) {
      const k = resolveSyncedKey(c, synced, byRel);
      if (k) delete synced[k];
    }
    const readopt: PushSprite[] = [];
    for (const a of planPush(goneCandidates, synced, { folderTreeKeys })) {
      if (a.kind !== 'adopt') continue;
      const abs = absByKey.get(a.key);
      if (!abs) continue;
      await assertSafeIoPath(abs, cwdAbs);
      readopt.push({
        key: a.key, pngBase64: (await readFile(abs)).toString('base64'), diskSha256: shaByKey.get(a.key)!,
        path: a.path, pathNames: a.pathNames, name: a.name,
      });
    }
    const readoptResults = readopt.length > 0 ? await pushSpritesAdaptive(readopt) : [];
    synced = await commitPushResults({
      synced,
      batchResults: readoptResults,
      candidates,
      sourceByKey,
      shaByKey,
      fpByKey,
      outDir: config.outDir,
    });
    await saveState({ ...state, synced });
    replaceResultsByKey(results, readoptResults);
  }

  // Remember the live cloud sha a refusal reported, so a later `push` (with or
  // without --force) has a baseline the concurrency check accepts. The manifest
  // hash can be absent for big documents, which used to dead-end this path.
  const rememberedCloud = rememberRefusedCloudShas(synced, results);
  if (rememberRefusedDiskShas(synced, results, shaByKey) || rememberedCloud) {
    await saveState({ ...state, synced });
  }

  const counts = { created: 0, updated: 0, unchanged: skipped, conflict: 0, error: 0 };
  for (const r of results) {
    if (r.status in counts) counts[r.status as keyof typeof counts]++;
  }
  const failed = counts.conflict + counts.error;
  const summary =
    `created ${counts.created}, updated ${counts.updated}, unchanged ${counts.unchanged}` +
    (counts.conflict ? `, conflicts ${counts.conflict}` : '') +
    (counts.error ? `, errors ${counts.error}` : '');
  if (progress) {
    if (failed) progress.warn(`Push finished with issues. ${summary}`);
    else progress.succeed(`Pushed. ${summary}`);
  }

  if (!quiet) {
    let printedIssues = 0;
    for (const r of results) {
      if (r.status === 'conflict') {
        if (printedIssues++ < 10) console.log(`  ${icon('warn')} ${r.key}: ${opts.force && r.lastWriteSource === 'editor' && !opts.overwriteEditorChanges ? `edited in MagicPixel — skipped. Add --overwrite-editor-changes to replace it.` : conflictHint(r.reason)}`);
      } else if (r.status === 'error') {
        if (printedIssues++ < 10) console.log(`  ${icon('fail')} ${r.key}: ${r.message ?? 'push failed'}`);
      }
    }
    if (printedIssues > 10) console.log(kleur.dim(`  …and ${printedIssues - 10} more`));
    if (counts.created > 0) {
      console.log(
        kleur.dim(
          `  ${counts.created} new sprite${counts.created === 1 ? '' : 's'} now live in your MagicPixel library ` +
            `(working set + ${relative(process.cwd(), outRoot)}). They appear in Connected as they import.`,
        ),
      );
    }
  }
  if (failed) process.exitCode = 1;
  const issues = [...preIssues];
  for (const r of results) {
    if (r.status === 'conflict') {
      issues.push({
        key: r.key,
        text: opts.force && r.lastWriteSource === 'editor' && !opts.overwriteEditorChanges
          ? 'edited in MagicPixel — skipped. Add --overwrite-editor-changes to replace it.'
          : conflictHint(r.reason),
      });
    } else if (r.status === 'error') {
      issues.push({ key: r.key, text: r.message ?? 'push failed' });
    }
  }
  return {
    ...counts, imported: matched.entries.length,
    keptAssetIds: collectKeptAssetIds(candidates, synced, results), scanned: candidates.length,
    issues, needsFlatten: flattenBlocked.map((a) => a.key),
  };
}

/**
 * Library documents that now mirror an in-scope local file: every successful
 * push result, plus unchanged candidates already recorded in sync state.
 */
export function collectKeptAssetIds(
  candidates: readonly Pick<PushCandidate, 'key'>[],
  synced: Readonly<Record<string, SyncedSprite>>,
  results: readonly PushResult[],
): string[] {
  const out = new Set<string>();
  for (const r of results) {
    if (r.assetId && (r.status === 'created' || r.status === 'updated' || r.status === 'unchanged')) out.add(r.assetId);
  }
  for (const c of candidates) {
    const id = synced[c.key]?.assetId;
    if (id) out.add(id);
  }
  return [...out];
}

/**
 * Sprites to re-send under `--force`: every sprite the cloud refused because it
 * also changed there, re-addressed as an update against the sha the refusal
 * reported. Not a bypass — the server still compares, so a save that lands in
 * between refuses again.
 */
export function forcedRetrySprites(
  results: readonly PushResult[],
  spriteByKey: ReadonlyMap<string, PushSprite>,
  flatten: boolean,
  overwriteEditorChanges = false,
): PushSprite[] {
  const out: PushSprite[] = [];
  for (const r of results) {
    if (r.status !== 'conflict' || r.reason !== 'cloud-changed' || !r.assetId) continue;
    // A newer save made in the MagicPixel editor is never silently undone.
    if (r.lastWriteSource === 'editor' && !overwriteEditorChanges) continue;
    const original = spriteByKey.get(r.key);
    if (!original) continue;
    // Skip a round we already tried with this exact baseline.
    if (r.sha256 && original.baseSha256 === r.sha256) continue;
    out.push({
      key: original.key,
      pngBase64: original.pngBase64,
      diskSha256: original.diskSha256,
      assetId: r.assetId,
      layerIdx: typeof r.layerIdx === 'number' ? r.layerIdx : (original.layerIdx ?? 0),
      baseSha256: r.sha256 ?? null,
      flatten,
    });
  }
  return out;
}

/** Overwrite the earlier outcome for every retried key, in place. */
/** Local files whose artboard was deleted in MagicPixel (refused as `not-found`). */
export function goneArtboardCandidates<C extends { key: string }>(
  results: readonly PushResult[],
  candidates: readonly C[],
): C[] {
  const gone = new Set(results.filter((r) => r.status === 'conflict' && r.reason === 'not-found').map((r) => r.key));
  return gone.size === 0 ? [] : candidates.filter((c) => gone.has(c.key));
}

export function replaceResultsByKey(results: PushResult[], updates: readonly PushResult[]): void {
  for (const u of updates) {
    const i = results.findIndex((r) => r.key === u.key);
    if (i >= 0) results[i] = u;
    else results.push(u);
  }
}

/**
 * Store the live cloud sha a `cloud-changed` refusal reported as this sprite's
 * pending baseline. Returns true when anything changed.
 */
export function rememberRefusedCloudShas(
  synced: Record<string, SyncedSprite>,
  results: readonly PushResult[],
): boolean {
  let changed = false;
  for (const r of results) {
    if (r.status !== 'conflict' || r.reason !== 'cloud-changed' || !r.sha256) continue;
    const prev = synced[r.key];
    if (!prev || prev.pendingCloudSha256 === r.sha256) continue;
    synced[r.key] = { ...prev, pendingCloudSha256: r.sha256 };
    changed = true;
  }
  return changed;
}


/**
 * Record the disk bytes MagicPixel refused for each sprite, so `sync` and the
 * watcher stop re-sending them every tick. A later success rewrites the row
 * without these fields; new bytes on disk no longer match them.
 */
export function rememberRefusedDiskShas(
  synced: Record<string, SyncedSprite>,
  results: readonly PushResult[],
  shaByKey: ReadonlyMap<string, string>,
): boolean {
  let changed = false;
  for (const r of results) {
    // A failed request is not a refusal: the watcher must try those bytes again.
    if ((r.status !== 'conflict' && r.status !== 'error') || r.transient) continue;
    const prev = synced[r.key];
    const disk = shaByKey.get(r.key);
    if (!prev || !disk) continue;
    const reason = r.status === 'conflict' ? r.reason : 'error';
    if (prev.refusedDiskSha256 === disk && prev.refusedReason === reason) continue;
    synced[r.key] = { ...prev, refusedDiskSha256: disk, refusedReason: reason };
    changed = true;
  }
  return changed;
}

/** One line for a sprite held back because MagicPixel refused these bytes. */
export function refusalHint(reason?: string): string {
  if (reason === 'error' || !reason) {
    return `MagicPixel refused this file — run \`${cmd('push')}\` to see why and try again.`;
  }
  return conflictHint(reason);
}

async function commitPushResults(opts: {
  synced: Record<string, SyncedSprite>;
  batchResults: PushResult[];
  candidates: PushCandidate[];
  sourceByKey: Map<string, string>;
  shaByKey: Map<string, string>;
  fpByKey: Map<string, PushCandidate>;
  outDir: string;
}): Promise<Record<string, SyncedSprite>> {
  const { batchResults, candidates, sourceByKey, shaByKey, fpByKey, outDir } = opts;
  const failedKeys = new Set(
    batchResults.filter((r) => r.status === 'conflict' || r.status === 'error').map((r) => r.key),
  );
  const batchKeys = new Set(batchResults.map((r) => r.key));
  const fingerprinted = applyDiskFingerprints(
    opts.synced,
    candidates.filter((c) => batchKeys.has(c.key) && !failedKeys.has(c.key)),
  );
  const nextSynced: Record<string, SyncedSprite> = { ...fingerprinted.next };
  for (const r of batchResults) {
    const stateKey = r.cloudKey && r.cloudKey !== r.key ? r.cloudKey : r.key;
    const sourceRel = sourceByKey.get(r.key) ?? sourceByKey.get(stateKey);
    if (stateKey !== r.key && (r.status === 'created' || r.status === 'updated')) {
      if (!sourceRel) await renameLocalSprite(outDir, r.key, stateKey);
    }
    if ((r.status === 'created' || r.status === 'updated' || r.status === 'unchanged') && r.assetId && r.sha256) {
      if (stateKey !== r.key) delete nextSynced[r.key];
      const diskSha256 = shaByKey.get(r.key) ?? shaByKey.get(stateKey) ?? nextSynced[stateKey]?.diskSha256;
      const fp = fpByKey.get(r.key) ?? fpByKey.get(stateKey);
      const previous = nextSynced[stateKey];
      nextSynced[stateKey] = {
        assetId: r.assetId,
        layerIdx: typeof r.layerIdx === 'number' ? r.layerIdx : (nextSynced[stateKey]?.layerIdx ?? 0),
        sha256: r.sha256,
        layers: 1,
        ...(diskSha256 ? { diskSha256 } : {}),
        ...(fp?.diskMtimeMs != null ? { diskMtimeMs: fp.diskMtimeMs } : {}),
        ...(fp?.diskSize != null ? { diskSize: fp.diskSize } : {}),
        ...(sourceRel ? { sourceRel } : {}),
        ...(previous?.releasedAt ? { releasedAt: previous.releasedAt } : {}),
        ...(previous?.releasedVersion != null ? { releasedVersion: previous.releasedVersion } : {}),
      };
    }
  }
  return nextSynced;
}

/** Persist disk sha256 onto existing synced rows so the next scan can skip. */
async function persistDiskFingerprints(state: SyncState, candidates: readonly PushCandidate[]): Promise<void> {
  const { next, changed } = applyDiskFingerprints(state.synced ?? {}, candidates);
  if (!changed) return;
  await saveState({ ...state, synced: next });
}

function conflictHint(reason?: string): string {
  switch (reason) {
    case 'cloud-changed':
      return `also changed in MagicPixel. Press Sync on that artboard to use MagicPixel's copy, or run \`${cmd('push --force')}\` to keep this local one.`;
    case 'would-flatten':
      return 'artboard has multiple layers or frames — re-run with --flatten to replace it.';
    case 'legacy-document':
      return 'document predates layer storage — open and save it once in MagicPixel.';
    case 'not-found':
      return 'artboard no longer exists in MagicPixel, and sending it again as a new file did not go through.';
    default:
      return `conflict — review both copies, then press the artboard's Sync button to use MagicPixel's copy.`;
  }
}

/**
 * Move a pushed sprite (and its `.meta` sidecar) to the disk path matching the
 * key the cloud assigned. Best effort: a failed move only means the next sync
 * re-downloads the sprite under its cloud name. Never used for sourceRel files.
 */
async function renameLocalSprite(outDir: string, fromKey: string, toKey: string): Promise<void> {
  const from = assetDiskPathFromKey(outDir, fromKey);
  const to = assetDiskPathFromKey(outDir, toKey);
  try {
    await mkdir(dirname(to), { recursive: true });
    await rename(from, to);
    await rename(`${from}.meta`, `${to}.meta`).catch(() => {});
  } catch {
    // Leave the file where it is; sync reconciles.
  }
}
