import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, loadState, saveState, statePath } from '../src/config.js';

/**
 * loadConfig must surface friendly, multi-line errors for hand-edited
 * magicpixel.json files with the wrong shape. These cases used to throw
 * cryptic TypeErrors deep in glob matching.
 */
describe('loadConfig shape validation', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mp-cfg-'));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function write(json: string) {
    await writeFile(join(dir, 'magicpixel.json'), json, 'utf8');
  }

  it('rejects top-level array', async () => {
    await write('[]');
    await expect(loadConfig(dir)).rejects.toThrow(/must be a JSON object/);
  });

  it('rejects include as string', async () => {
    await write(JSON.stringify({ include: '**/*' }));
    await expect(loadConfig(dir)).rejects.toThrow(/"include" must be an array/);
  });

  it('rejects emitIndex as string', async () => {
    await write(JSON.stringify({ emitIndex: 'true' }));
    await expect(loadConfig(dir)).rejects.toThrow(/"emitIndex" must be a boolean/);
  });

  it('rejects outDir with parent-traversal segment', async () => {
    await write(JSON.stringify({ outDir: '../escape' }));
    await expect(loadConfig(dir)).rejects.toThrow(/outDir must not contain/);
  });

  it('rejects connect as string', async () => {
    await write(JSON.stringify({ connect: 'Assets/**' }));
    await expect(loadConfig(dir)).rejects.toThrow(/"connect" must be an array/);
  });

  it('rejects connect globs with parent-traversal segments', async () => {
    await write(JSON.stringify({ outDir: 'src/assets/mp', connect: ['Assets/../Scripts/**'] }));
    await expect(loadConfig(dir)).rejects.toThrow(/\.\./);
  });

  it('defaults connect to [] and rejects a null-byte glob', async () => {
    await write(JSON.stringify({ outDir: 'src/assets/mp', include: ['**/*'] }));
    const empty = await loadConfig(dir);
    expect(empty.connect).toEqual([]);
    await write(JSON.stringify({ outDir: 'src/assets/mp', connect: ['ok/**', 'bad\0glob'] }));
    await expect(loadConfig(dir)).rejects.toThrow(/null byte/);
  });

  it('accepts a well-formed config', async () => {
    await write(JSON.stringify({ outDir: 'src/assets/mp', include: ['**/*'], emitIndex: false }));
    const cfg = await loadConfig(dir);
    expect(cfg.outDir).toBe('src/assets/mp');
    expect(cfg.emitIndex).toBe(false);
  });
});

describe('loadState corrupt-quarantine recovery', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mp-state-'));
    await mkdir(join(dir, '.magicpixel'), { recursive: true });
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('moves a corrupt state.json aside and falls back to {} (so the CLI never wedges)', async () => {
    const sPath = statePath(dir);
    await writeFile(sPath, 'not json {', 'utf8');
    const warn = (() => { const orig = console.warn; console.warn = () => {}; return orig; })();
    try {
      const state = await loadState(dir);
      expect(state).toEqual({});
    } finally {
      console.warn = warn;
    }
    // The original file must be gone — quarantined under a sibling name.
    expect(existsSync(sPath)).toBe(false);
    const siblings = await readdir(join(dir, '.magicpixel'));
    expect(siblings.some((n) => n.startsWith('state.json.corrupt-'))).toBe(true);
  });

  it('strips untrusted sourceRel from state.json', async () => {
    const sPath = statePath(dir);
    await writeFile(
      sPath,
      JSON.stringify({
        synced: {
          'ui/hud/hud': { assetId: 'a', layerIdx: 0, sha256: 'aa'.repeat(32), sourceRel: 'Assets/UI/hud.png' },
          'evil/evil': { assetId: 'b', layerIdx: 0, sha256: 'bb'.repeat(32), sourceRel: 'Assets/../package.json' },
        },
      }),
      'utf8',
    );
    const state = await loadState(dir);
    expect(state.synced?.['ui/hud/hud']?.sourceRel).toBe('Assets/UI/hud.png');
    expect(state.synced?.['evil/evil']?.sourceRel).toBeUndefined();
  });

  it('re-reads a state.json that is being written instead of quarantining it', async () => {
    const sPath = statePath(dir);
    const whole = JSON.stringify({ lastSync: '2026-12-12T00:00:00.000Z' });
    const quarantined = async () => (await readdir(join(dir, '.magicpixel'))).filter((n) => n.startsWith('state.json.corrupt-')).length;
    const before = await quarantined();
    await writeFile(sPath, whole.slice(0, 10), 'utf8');
    const finish = new Promise<void>((r) => setTimeout(() => { writeFile(sPath, whole, 'utf8').then(() => r()); }, 20));
    const state = await loadState(dir);
    await finish;
    expect(state.lastSync).toBe('2026-12-12T00:00:00.000Z');
    expect(await quarantined()).toBe(before);
  });

  it('saveState replaces state.json whole and leaves no staging file', async () => {
    const sPath = statePath(dir);
    await writeFile(sPath, '{"lastSync":"old"}', 'utf8');
    const big = { synced: Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`k/${i}`, { assetId: `a${i}`, layerIdx: 0, sha256: 'ab'.repeat(32) }])) };
    const reads: string[] = [];
    let done = false;
    const reader = (async () => {
      while (!done) {
        try { reads.push(await readFile(sPath, 'utf8')); } catch { /* between unlink and rename on some FS */ }
        await new Promise((r) => setImmediate(r));
      }
    })();
    await saveState(big as never, dir);
    done = true;
    await reader;
    for (const raw of reads) expect(() => JSON.parse(raw)).not.toThrow();
    expect(Object.keys((await loadState(dir)).synced ?? {})).toHaveLength(5000);
    const siblings = await readdir(join(dir, '.magicpixel'));
    expect(siblings.filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('saveState writes directly without creating state.json tmp files', async () => {
    const sPath = statePath(dir);
    await saveState({ lastSync: '2026-06-02T00:00:00.000Z', assets: { a: 'cards/tree' } }, dir);
    const state = await loadState(dir);
    expect(state.assets?.a).toBe('cards/tree');
    const siblings = await readdir(join(dir, '.magicpixel'));
    expect(siblings.filter((n) => /^state\.json\.\d+\.[0-9a-f]{16}\.tmp$/.test(n))).toEqual([]);
  });

  it('round-trips manifest validators so a one-shot sync can send If-None-Match', async () => {
    const etags = { 'https://api.example.com/manifest?since=x': 'W/"m1-abc"' };
    await saveState({ manifestEtags: etags }, dir);
    expect((await loadState(dir)).manifestEtags).toEqual(etags);
  });

  it('round-trips release and pending-conflict baselines', async () => {
    await saveState({
      synced: {
        'items/sword': {
          assetId: 'asset-1',
          layerIdx: 0,
          sha256: 'cloud-old',
          diskSha256: 'disk-old',
          releasedAt: '2026-09-21T10:01:00Z',
          releasedVersion: 8,
          pendingCloudSha256: 'cloud-new',
        },
      },
    }, dir);
    expect((await loadState(dir)).synced?.['items/sword']).toMatchObject({
      releasedAt: '2026-09-21T10:01:00Z',
      releasedVersion: 8,
      pendingCloudSha256: 'cloud-new',
    });
  });
});
