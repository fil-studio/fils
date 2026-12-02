import { Readable } from 'stream';
import { finished } from 'stream/promises';
import path from "path";
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { imageUrl, SanityImageParams } from './image';
import { sanityClient } from './client';

/**
 * Allows downloading Sanity Assets to static
 * site distribution
 */

const settings = {
  distributionPath: 'public', //defaults to public
  staticPath: '/cms-assets' // default path for assets
}

let dst = `./${settings.distributionPath}${settings.staticPath}`;
// mkdirSync(dst, {recursive: true});

/**
 * Updates Static Site Settings for Sanity's downloading
 * Defaults are 'public' and '/assets/files/'
 * Make sure to call this at the very beginning of your site generator's config!
 * @param basePath distribution base path (i.e. public)
 * @param staticPath site's path for downloaded files (i.e. /assets/files)
 */
export function updateDistributionSettings(basePath:string, staticPath:string) {
  settings.distributionPath = basePath;
  settings.staticPath= staticPath;

  dst = `./${settings.distributionPath}${settings.staticPath}`;
  // mkdirSync(dst, {recursive: true});
}

type Session = { id: string, downloaded: number, skipped: number, total: number, failed: string[] };
const sessions = new Map<string, Session>();
let currentSessionId = 'default';

function getSession(id: string): Session {
  if (!sessions.has(id)) sessions.set(id, { id, downloaded: 0, skipped: 0, total: 0, failed: [] });
  return sessions.get(id)!;
}

/**
 * Call in every data file to begin a named download session.
 * Sessions are independent — concurrent data files each get their own recap line.
 * @param id session label shown in the recap (optional)
 */
export function initDownloadSession(id = 'default') {
  currentSessionId = id;
  sessions.set(id, { id, downloaded: 0, skipped: 0, total: 0, failed: [] });
}

const completionTimers = new Map<string, ReturnType<typeof setTimeout>>();

function printProgress(s: Session) {
  const failedSuffix = s.failed.length ? `, ${s.failed.length} FAILED` : '';
  process.stdout.write(`\r⬇️  [${s.id}] ${s.downloaded} downloaded, ${s.skipped} cached${failedSuffix}...`);

  // Defer the completion check so all synchronous downloadFile calls in the
  // same tick finish incrementing total before we decide we're done.
  if (completionTimers.has(s.id)) clearTimeout(completionTimers.get(s.id)!);
  completionTimers.set(s.id, setTimeout(() => {
    completionTimers.delete(s.id);
    const done = s.downloaded + s.skipped + s.failed.length;
    if (done === s.total && s.total > 0) {
      const icon = s.failed.length ? '⚠️' : '✅';
      process.stdout.write(`\r${icon} [${s.id}] ${s.downloaded} downloaded, ${s.skipped} cached${failedSuffix}    \n`);
    }
  }, 0));
}

function onDownloaded(id: string) {
  const s = getSession(id);
  s.downloaded++;
  printProgress(s);
}

function onSkipped(id: string) {
  const s = getSession(id);
  s.skipped++;
  printProgress(s);
}

function onFailed(id: string, fileName: string) {
  const s = getSession(id);
  s.failed.push(fileName);
  printProgress(s);
}

export function getSessionProgress() {
  const s = getSession(currentSessionId);
  if(s.total === 0) return 1;
  return (s.downloaded + s.skipped + s.failed.length) / s.total;
}

/**
 * Filenames that failed to download after exhausting retries, for the given
 * session (defaults to whichever session is currently active). Check this
 * after the getSessionProgress() polling loop reaches 1 — a non-empty array
 * means some files were never actually written, and the build should fail
 * loudly rather than silently ship pages referencing missing assets.
 */
export function getSessionFailures(id: string = currentSessionId): string[] {
  return getSession(id).failed;
}

/**
 * Internal use only:
 * Will create the destination path if not found
 */
function checkPath() {
  if(!existsSync(dst)) {
    mkdirSync(dst, {recursive: true});
  }
}

// Tracks which asset "version" (Sanity's own assetId — a content-derived
// hash, so a genuinely new upload always gets a genuinely new one) last
// produced the file currently sitting at a given fileName. Only meaningful
// for downloads given an explicit versionKey (see downloadFile/downloadAsset
// below) — a plain existsSync check is otherwise sufficient, since a default
// {assetId}.{ext} filename already IS the version, baked into the name
// itself. Without this, a caller passing its own stable custom fileName
// (e.g. a slug that stays the same across re-uploads) would silently keep
// serving whatever was downloaded the FIRST time forever, since existsSync
// alone can't tell "same name, old content" apart from "same name, still
// current" — this is what makes that safe.
//
// Persisted as JSON right inside the downloads folder (dst) so it survives
// across builds exactly the same way the downloaded files themselves do — a
// CI cache step covering that folder covers this for free too, no separate
// cache path needed. It does then need to be kept off the live deploy
// itself — see @fil-studio/hosted-clients' [ignore] setting.
const MANIFEST_FILENAME = '.manifest.json';
let manifest: Record<string, string> | null = null;

function loadManifest(): Record<string, string> {
  if (manifest) return manifest;
  try {
    manifest = JSON.parse(readFileSync(path.resolve(dst, MANIFEST_FILENAME), 'utf8'));
  } catch {
    manifest = {};
  }
  return manifest!;
}

function saveManifest() {
  if (!manifest) return;
  checkPath();
  writeFileSync(path.resolve(dst, MANIFEST_FILENAME), JSON.stringify(manifest));
}

// No versionKey given → true (bare existsSync is enough, matches the
// original behavior exactly). versionKey given → only true if the manifest
// agrees the file on disk is still that exact version.
function isVersionCurrent(fileName: string, versionKey?: string): boolean {
  if (!versionKey) return true;
  return loadManifest()[fileName] === versionKey;
}

function recordVersion(fileName: string, versionKey?: string) {
  if (!versionKey) return;
  loadManifest()[fileName] = versionKey;
  saveManifest();
}

// Delays (ms) between attempts after the first, for transient network
// flakiness during bulk downloads (e.g. a cold rebuild fetching 1000s of
// images at once). Total 4 attempts (1 initial + 3 retries).
const RETRY_DELAYS = [300, 600, 1200];

async function fetchWithRetry(url: string): Promise<Response> {
  let lastError: unknown;
  for (let i = 0; i <= RETRY_DELAYS.length; i++) {
    try {
      return await fetch(url);
    } catch (error) {
      lastError = error;
      if (i < RETRY_DELAYS.length) {
        await new Promise(resolve => setTimeout(resolve, RETRY_DELAYS[i]));
      }
    }
  }
  throw lastError;
}

const downloadPromises = new Map<string, Promise<void>>();

// Never rejects — a failure after exhausting retries is recorded via
// onFailed() and swallowed here, not thrown, so this stays safe to call
// fire-and-forget (see downloadFile below) without risking an unhandled
// promise rejection crashing the build.
async function doDownload(url, fileName, sessionId: string, versionKey?: string) {
  const destination = path.resolve(dst, fileName);

  if (downloadPromises.has(fileName)) {
    try {
      await downloadPromises.get(fileName);
      onDownloaded(sessionId);
    } catch {
      onFailed(sessionId, fileName);
    }
    return;
  }

  if(existsSync(destination) && isVersionCurrent(fileName, versionKey)) {
    onDownloaded(sessionId);
    return;
  }

  const downloadPromise = (async () => {
    try {
      const res = await fetchWithRetry(url);
      // 'wx' (original behavior, unversioned): fails loudly on a genuine
      // collision — two processes racing to write the same brand-new file —
      // caught below and treated as "someone else already got it, fine".
      // 'w' (versioned): we've already decided above this needs a fresh
      // write regardless of whatever's currently at destination — 'wx'
      // would just throw EEXIST on the stale file and get swallowed by that
      // same catch, silently keeping the OLD content forever.
      const fileStream = createWriteStream(destination, { flags: versionKey ? 'w' : 'wx' });
      //@ts-ignore
      await finished(Readable.fromWeb(res.body).pipe(fileStream));
      recordVersion(fileName, versionKey);
    } finally {
      downloadPromises.delete(fileName);
    }
  })();

  downloadPromises.set(fileName, downloadPromise);

  try {
    await downloadPromise;
    onDownloaded(sessionId);
  } catch (error) {
    if (error.code === 'EEXIST') {
      onDownloaded(sessionId);
    } else {
      console.error(`Failed to download ${fileName} after retries:`, error.message);
      onFailed(sessionId, fileName);
    }
  }
}

/**
 * Generic download from URL. Must be called by all utils
 * @param url URL to file
 * @param fileName file's name in your static folder
 * @param versionKey Optional cache-correctness key (e.g. Sanity's own
 *   assetId) for when fileName is a stable custom name rather than one that
 *   already encodes the asset's identity (like the default {assetId}.{ext}
 *   downloadAsset uses). Without this, a stable custom fileName has no way
 *   to tell "still the same file" apart from "was replaced, needs
 *   re-downloading" — see isVersionCurrent's own comment.
 * @returns url string to site's path. i.e. /assets/files/image.webp
 */
export const downloadFile = (async (url, fileName, versionKey?: string) => {
  const sessionId = currentSessionId; // capture at call time
  checkPath();
  getSession(sessionId).total++;

  const fullPath = path.resolve(dst, fileName);
  if(existsSync(fullPath) && isVersionCurrent(fileName, versionKey)) {
    onSkipped(sessionId);
    return `${settings.staticPath}/${fileName}`;
  }

  doDownload(url, fileName, sessionId, versionKey); // fire and forget — safe, doDownload never rejects

  return `${settings.staticPath}/${fileName}`;
});

/**
 * Generic download from URL. Must be called by all utils
 * @param url URL to file
 * @param fileName file's name in your static folder
 * @param versionKey Optional cache-correctness key — see downloadFile's own
 *   doc comment.
 * @returns url string to site's path. i.e. /assets/files/image.webp
 */
export const downloadFileSync = (async (url, fileName, versionKey?: string) => {
  const sessionId = currentSessionId; // capture at call time
  checkPath();
  getSession(sessionId).total++;

  if(existsSync(path.resolve(dst, fileName)) && isVersionCurrent(fileName, versionKey)) {
    onSkipped(sessionId);
    return `${settings.staticPath}/${fileName}`;
  }

  const res = await fetchWithRetry(url);

  const destination = path.resolve(dst, fileName);
  // See doDownload's own comment on 'wx' vs 'w'.
  const fileStream = createWriteStream(destination, { flags: versionKey ? 'w' : 'wx' });
  //@ts-ignore
  await finished(Readable.fromWeb(res.body).pipe(fileStream));
  recordVersion(fileName, versionKey);
  setTimeout(() => {
    onDownloaded(sessionId);
  }, 100);

  return `${settings.staticPath}/${fileName}`;
});

function getImageFilename(img, options: SanityImageParams, suffix = "") {
  const parts = img.asset._ref.split('-');
  const originalExt = parts[parts.length - 1];

  if (options.original) return `${img.asset._ref}.${originalExt}`;

  let baseName = suffix !== "" ? `${img.asset._ref}-${suffix}` : `${img.asset._ref}`;
  if (options.width) baseName += `&w=${options.width}`;
  if (options.height) baseName += `&h=${options.height}`;
  if (options.quality) baseName += `&q=${options.quality}`;
  if (options.format && options.format !== 'webp') baseName += `&fm=${options.format}`;
  if (options.custom) baseName += `&${options.custom}`;

  return `${baseName}.${options.format ?? 'webp'}`;
}

/**
 * Uses imageURL internally to fetch webp image
 * @param img Sanity's Image field (containing asset inside img.asset)
 * @param options imageUrl options (SanityImageParams)
 * @param suffix suffix to add at the end of basePath (sueful when generating several image versions)
 * @returns url string to site's path. i.e. /assets/files/image.webp
 */
export async function getImageFile(img, options:SanityImageParams, suffix="") {
  if(!img && !img.asset) return "";
  const fileName = getImageFilename(img, options);
  const url = downloadFile(imageUrl(img, options), fileName);
  return url;
}

/**
 * Named width ladders for getImageSrcSet. Kept short and deliberate rather
 * than a long device-width enumeration — these are build-time downloads
 * (one file per width, stored in the static output), not requests against
 * an on-demand image CDN, so every extra width is a real file written to
 * disk on every build. 'default' suits inline/card images; 'hero' suits
 * full-bleed/background images that can occupy the entire viewport on large
 * screens and therefore need larger top-end variants.
 */
export const imageSrcSetPresets = {
  default: [640, 960, 1280, 1920],
  hero: [960, 1440, 1920, 2560],
} as const;

export type ImageSrcSetPreset = keyof typeof imageSrcSetPresets;

export interface SanitySrcSetParams extends Omit<SanityImageParams, 'width' | 'height'> {
  /** Named width ladder (see imageSrcSetPresets). Ignored if `widths` is set. Defaults to 'default'. */
  preset?: ImageSrcSetPreset;
  /** Explicit widths (px) to generate, overriding `preset` for a one-off case. */
  widths?: number[];
  /**
   * The `sizes` attribute for the consuming <img>/<source> — how much of the
   * viewport width the image actually occupies at each breakpoint, which is
   * a layout/CSS concern this function has no visibility into. Defaults to
   * '100vw' (full viewport width); override per usage to match the real
   * layout, e.g. '(min-width: 1024px) 50vw, 100vw' for a two-column grid.
   */
  sizes?: string;
}

export interface ImageSrcSet {
  /** Fallback <img src> for browsers that ignore srcset — the largest generated width. */
  src: string;
  srcset: string;
  sizes: string;
}

/**
 * Downloads one file per width in the resolved ladder (via getImageFile, so
 * caching/dedup/session-progress tracking all apply per-width exactly like a
 * single getImageFile call) and returns a ready-to-spread {src, srcset,
 * sizes} object for an <img>/<source>.
 * @param img Sanity's Image field (containing asset inside img.asset)
 * @param options preset/widths + sizes, plus the usual SanityImageParams (quality/format/custom)
 * @param suffix suffix to add at the end of basePath (useful when generating several image versions)
 * @returns {src, srcset, sizes} — src is the largest width's URL, srcset is a ready-to-use `"url Nw, ..."` string
 */
export async function getImageSrcSet(
  img,
  options: SanitySrcSetParams = {},
  suffix = "",
): Promise<ImageSrcSet> {
  const sizes = options.sizes ?? '100vw';
  if (!img?.asset) return { src: "", srcset: "", sizes };

  // Sorted ascending regardless of input order, so `src`'s "last = largest"
  // assumption below holds even for a hand-passed, unsorted `widths` list.
  const widths = [...(options.widths ?? imageSrcSetPresets[options.preset ?? 'default'])].sort(
    (a, b) => a - b,
  );
  const imgParams: SanityImageParams = {
    quality: options.quality,
    format: options.format,
    custom: options.custom,
  };

  const urls = await Promise.all(
    widths.map((width) => getImageFile(img, { ...imgParams, width }, suffix)),
  );

  return {
    src: urls[urls.length - 1],
    srcset: urls.map((url, i) => `${url} ${widths[i]}w`).join(', '),
    sizes,
  };
}

/**
 * Generic Sanity's Asset download
 * @param asset Sanity's asset
 * @param fileName Optional custom filename (e.g. a document's own slug) —
 *   defaults to Sanity's own {assetId}.{extension}. Caching stays correct
 *   either way: the asset's own assetId is passed through as the download's
 *   versionKey automatically, so replacing the underlying file (a new
 *   upload, same custom fileName) is detected and re-downloaded rather than
 *   silently serving the old content forever — see downloadFile's own doc
 *   comment.
 * @returns url string to site's path. i.e. /assets/files/image.webp
 */
export async function downloadAsset(asset, fileName?: string) {
  const file = await sanityClient.getDocument(asset._ref);
  const name = fileName ?? `${file.assetId}.${file.extension}`;
  return downloadFile(file.url, name, file.assetId);
}

/**
 * Uses imageURL internally to fetch webp image
 * @param img Sanity's Image field (containing asset inside img.asset)
 * @param options imageUrl options (SanityImageParams)
 * @param suffix suffix to add at the end of basePath (sueful when generating several image versions)
 * @returns url string to site's path. i.e. /assets/files/image.webp
 */
export async function getImageFileSync(img, options:SanityImageParams, suffix="") {
  if(!img && !img.asset) return "";
  const fileName = getImageFilename(img, options);
  const url = await downloadFileSync(imageUrl(img, options), fileName);
  return url;
}

/**
 * Generic Sanity's Asset download
 * @param asset Sanity's asset
 * @param fileName Optional custom filename — see downloadAsset's own doc
 *   comment.
 * @returns url string to site's path. i.e. /assets/files/image.webp
 */
export async function downloadAssetSync(asset, fileName?: string) {
  const file = await sanityClient.getDocument(asset._ref);
  const name = fileName ?? `${file.assetId}.${file.extension}`;
  return await downloadFileSync(file.url, name, file.assetId);
}