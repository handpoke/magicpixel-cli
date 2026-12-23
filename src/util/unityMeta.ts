/**
 * Unity `.meta` generation for CLI-synced sprites.
 *
 * MIRROR: the TextureImporter body below is byte-identical to the in-app
 * engine's (`src/utils/unitySync/unityMeta.ts`) so both sync paths produce the
 * same pixel-art-correct importer settings. A sync test
 * (`src/utils/unitySync/__tests__/unityMetaMirror.test.ts`) fails if they
 * drift. The duplication is deliberate: the CLI is published as a standalone
 * npm package and cannot import from the web app's source tree.
 *
 * GUIDs are derived deterministically from the asset identity, so re-running
 * sync never changes a sprite's GUID and Unity scene/prefab references survive.
 * The identity is the artboard's place in its document, which passes to another
 * artboard when one is added or removed in front of it, so a new `.meta` never
 * takes a GUID that stands beside it already.
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

export const DEFAULT_UNITY_PPU = 32;

/** 32-char hex GUID, stable for a given seed. */
export function unityGuid(seed: string): string {
  return createHash('sha256').update(seed).digest('hex').slice(0, 32);
}

/**
 * TextureImporter meta tuned for pixel art:
 * - textureType 8 (Sprite), single sprite mode
 * - filterMode 0 (Point — no filtering)
 * - textureCompression 0 (none)
 * - mipmaps off, nPOTScale 0 (keep original size), wrap clamp
 * - alphaIsTransparency 1
 */
export function buildTextureImporterMeta(guid: string, ppu: number): string {
  return `fileFormatVersion: 2
guid: ${guid}
TextureImporter:
  internalIDToNameTable: []
  externalObjects: {}
  serializedVersion: 12
  mipmaps:
    mipMapMode: 0
    enableMipMap: 0
    sRGBTexture: 1
    linearTexture: 0
    fadeOut: 0
    borderMipMap: 0
    mipMapsPreserveCoverage: 0
    alphaTestReferenceValue: 0.5
    mipMapFadeDistanceStart: 1
    mipMapFadeDistanceEnd: 3
  bumpmap:
    convertToNormalMap: 0
    externalNormalMap: 0
    heightScale: 0.25
    normalMapFilter: 0
    flipGreenChannel: 0
  isReadable: 0
  streamingMipmaps: 0
  streamingMipmapsPriority: 0
  vTOnly: 0
  ignoreMipmapLimit: 0
  grayScaleToAlpha: 0
  generateCubemap: 6
  cubemapConvolution: 0
  seamlessCubemap: 0
  textureFormat: 1
  maxTextureSize: 2048
  textureSettings:
    serializedVersion: 2
    filterMode: 0
    aniso: 1
    mipBias: 0
    wrapU: 1
    wrapV: 1
    wrapW: 1
  nPOTScale: 0
  lightmap: 0
  compressionQuality: 50
  spriteMode: 1
  spriteExtrude: 1
  spriteMeshType: 1
  alignment: 0
  spritePivot: {x: 0.5, y: 0.5}
  spritePixelsToUnits: ${ppu}
  spriteBorder: {x: 0, y: 0, z: 0, w: 0}
  spriteGenerateFallbackPhysicsShape: 1
  alphaUsage: 1
  alphaIsTransparency: 1
  spriteTessellationDetail: -1
  textureType: 8
  textureShape: 1
  singleChannelComponent: 0
  flipbookRows: 1
  flipbookColumns: 1
  maxTextureSizeSet: 0
  compressionQualitySet: 0
  textureFormatSet: 0
  ignorePngGamma: 0
  applyGammaDecoding: 0
  swizzle: 50462976
  cookieLightType: 0
  platformSettings:
  - serializedVersion: 4
    buildTarget: DefaultTexturePlatform
    maxTextureSize: 16384
    resizeAlgorithm: 0
    textureFormat: -1
    textureCompression: 0
    compressionQuality: 50
    crunchedCompression: 0
    allowsAlphaSplitting: 0
    overridden: 0
    ignorePlatformSupport: 0
    androidETC2FallbackOverride: 0
    forceMaximumCompressionQuality_BC6H_BC7: 0
  spriteSheet:
    serializedVersion: 2
    sprites: []
    outline: []
    customData:
    physicsShape: []
    bones: []
    spriteID:
    internalID: 0
    vertices: []
    indices:
    edges: []
    weights: []
    secondaryTextures: []
    spriteCustomMetadata:
      entries: []
    nameFileIdTable: {}
  mipmapLimitGroupName:
  pSDRemoveMatte: 0
  userData:
  assetBundleName:
  assetBundleVariant:
`;
}

export interface UnityMetaSprite {
  /** Manifest entry id — the GUID seed (stable across renames). */
  id: string;
  /** Absolute path of the synced PNG. */
  pngPath: string;
}

export interface UnityMetaResult {
  written: number;
  failed: number;
}

/** The GUIDs of every `.meta` in a folder. */
async function guidsIn(dir: string): Promise<Set<string>> {
  const guids = new Set<string>();
  for (const name of await readdir(dir)) {
    if (!name.endsWith('.meta')) continue;
    const meta = await readFile(join(dir, name), 'utf8').catch(() => '');
    const guid = /^guid: *([0-9a-f]{32})/m.exec(meta)?.[1];
    if (guid) guids.add(guid);
  }
  return guids;
}

/**
 * Write `<file>.png.meta` beside each synced PNG that doesn't have one yet.
 *
 * Existing `.meta` files are never overwritten: once Unity has imported a
 * sprite the user may have tweaked its importer settings (pivot, slicing,
 * PPU) and clobbering that on every sync would be hostile. Delete the `.meta`
 * to regenerate it.
 */
export async function writeMissingUnityMetas(
  sprites: UnityMetaSprite[],
  ppu: number = DEFAULT_UNITY_PPU,
): Promise<UnityMetaResult> {
  const result: UnityMetaResult = { written: 0, failed: 0 };
  const guidsByDir = new Map<string, Set<string>>();
  for (const sprite of sprites) {
    const metaPath = `${sprite.pngPath}.meta`;
    if (!existsSync(sprite.pngPath) || existsSync(metaPath)) continue;
    try {
      const dir = dirname(sprite.pngPath);
      const taken = guidsByDir.get(dir) ?? (await guidsIn(dir));
      guidsByDir.set(dir, taken);
      let guid = unityGuid(sprite.id);
      if (taken.has(guid)) guid = unityGuid(`${sprite.id}/${basename(sprite.pngPath)}`);
      taken.add(guid);
      await writeFile(metaPath, buildTextureImporterMeta(guid, ppu));
      result.written++;
    } catch {
      // Non-fatal: Unity generates its own default .meta on import. Counted
      // so `sync` can surface a single warning line instead of failing.
      result.failed++;
    }
  }
  return result;
}

/**
 * Move each renamed sprite's `.meta` to its new name, so the importer settings
 * and the GUID that scenes and prefabs point at stay with the sprite. Every
 * one is read before any is written, so sprites that trade names or pass them
 * on each keep their own; one that already stands at a new name stays.
 */
export async function moveUnityMetas(moves: readonly { from: string; to: string }[]): Promise<void> {
  const metas = new Map<string, Buffer>();
  for (const { from } of moves) {
    const meta = await readFile(`${from}.meta`).catch(() => null);
    if (meta) metas.set(from, meta);
  }
  const moved = new Set<string>();
  const placed = new Set<string>();
  for (const { from, to } of moves) {
    const meta = metas.get(from);
    if (!meta || moved.has(from) || placed.has(to) || !existsSync(to)) continue;
    if (existsSync(`${to}.meta`) && !metas.has(to)) continue;
    try {
      await writeFile(`${to}.meta`, meta);
    } catch {
      continue; // The old one stays; a new one is written like for any sprite without.
    }
    moved.add(from);
    placed.add(to);
  }
  for (const from of moved) {
    if (!placed.has(from)) await unlink(`${from}.meta`).catch(() => {});
  }
}

/** 9-slice insets in pixels from the manifest (`border`), measured from each edge. */
export interface SpriteBorder {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

const BORDER_LINE = /^([ \t]*)spriteBorder: \{[^}\r\n]*\}/m;
const MESH_LINE = /^([ \t]*)spriteMeshType: \d+/m;
const SINGLE_SPRITE = /^[ \t]*spriteMode: 1\b/m;

/**
 * The meta with this sprite border (Unity order: x left, y bottom, z right,
 * w top) and a Full Rect mesh, which Unity needs to draw a bordered sprite
 * tiled. Every other line stays as it is. `null` when the meta is not a
 * single-sprite TextureImporter, which this never rewrites, or the border is
 * not whole pixels.
 */
export function withSpriteBorder(meta: string, border: SpriteBorder): string | null {
  if (!SINGLE_SPRITE.test(meta) || !BORDER_LINE.test(meta) || !MESH_LINE.test(meta)) return null;
  const { left, top, right, bottom } = border;
  // Whole pixels only: anything else from the manifest never reaches the YAML.
  if (![left, top, right, bottom].every((v) => Number.isInteger(v) && v >= 0)) return null;
  return meta
    .replace(BORDER_LINE, `$1spriteBorder: {x: ${left}, y: ${bottom}, z: ${right}, w: ${top}}`)
    .replace(MESH_LINE, '$1spriteMeshType: 0');
}

export interface UnityBorderSprite {
  /** Absolute path of the synced PNG. */
  pngPath: string;
  border: SpriteBorder;
}

/**
 * Write each sprite's 9-slice border (set on its artboard in MagicPixel) into
 * its `.meta`. Only the border and mesh-type lines change, and only when they
 * differ, so pivot, pixels per unit and every other importer setting the user
 * chose in Unity stay. A sprite without a border in the manifest is never
 * touched, so a border set by hand in Unity survives.
 */
export async function writeUnitySpriteBorders(sprites: UnityBorderSprite[]): Promise<UnityMetaResult> {
  const result: UnityMetaResult = { written: 0, failed: 0 };
  for (const sprite of sprites) {
    const metaPath = `${sprite.pngPath}.meta`;
    if (!existsSync(metaPath)) continue;
    try {
      const meta = await readFile(metaPath, 'utf8');
      const next = withSpriteBorder(meta, sprite.border);
      if (next === null || next === meta) continue;
      await writeFile(metaPath, next);
      result.written++;
    } catch {
      result.failed++;
    }
  }
  return result;
}
