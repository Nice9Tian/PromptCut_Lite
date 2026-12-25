import path from "node:path";
import fs from "node:fs/promises";
import crypto from "node:crypto";
import { createReadStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { AsyncLocalStorage } from "node:async_hooks";

const MEDIA_CONTEXT_KEY = Symbol.for("promptcut.asset.media-context.v2");
export const mediaContext = globalThis[MEDIA_CONTEXT_KEY] ??= new AsyncLocalStorage();

export function sanitizeFilename(name) {
  return name.replace(/[/\\]/g, "").replace(/\.\./g, "");
}

/**
 * Read-only trusted factory registry; HTTP fields cannot register root, and bundled instances
 * share the same directory identity.
 */
export function projectScope(root) {
  return globalThis[Symbol.for("promptcut.asset.project-roots.v2")]?.get(path.resolve(root)) ?? null;
}

export function outRoot(root) {
  if (projectScope(root)) return path.join(path.resolve(root), "out");
  return process.env.PROMPTCUT_EXPORT_DIR || path.resolve(root, "out");
}

export function inside(file, dir) {
  const target = path.resolve(file);
  const base = path.resolve(dir);
  return target === base || target.startsWith(base + path.sep);
}

/**
 * System error codes for "file not found"; others (no permission, device error) indicate read
 * failures, not non-existence.
 */
export const ABSENT_CODES = new Set(["ENOENT", "ENOTDIR", "EISDIR"]);

/**
 * Status verdicts returned to the page by the asset read endpoint: `absent` = the file definitely
 * does not exist; `outside` = the path is outside the asset catalog, this endpoint will not serve it.
 */
export const MEDIA_VERDICT_HEADER = "X-PC-Media-Verdict";

/**
 * Asset disk storage directory. Both uploads and media collection (vite-plugin-collect) write here,
 * so /@media/<filename> can retrieve files from both sides.
 *
 * Since A1, this is also the **local content store**: imported assets are stored as
 * `<sha256>.<originalExt>`, with only one file per identical content: importing again after
 * modifying mtime or changing the filename still yields the same key.
 */
export function mediaDir(root) {
  return path.resolve(outRoot(root), "media");
}

/* ------------------------------------------------------------------ *
 * Content hash and local content store
 * ------------------------------------------------------------------ */

export function isMediaHash(value) {
  return /^[0-9a-f]{64}$/.test(String(value || "").toLowerCase());
}

/** File extension in the filename (without dot, lowercase). Returns an empty string if none */
export function extOfName(name) {
  const base = String(name || "").split(/[/\\]/).pop() || "";
  const i = base.lastIndexOf(".");
  if (i <= 0 || i === base.length - 1) return "";
  return base.slice(i + 1).toLowerCase().replace(/[^a-z0-9]/g, "");
}

const CONTENT_TYPES = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mkv: "video/x-matroska",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  wav: "audio/wav",
  ogg: "audio/ogg",
  flac: "audio/flac",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  svg: "image/svg+xml",
};

/** Extension → Content-Type. Defaults to application/octet-stream if unrecognized */
export function contentTypeForExt(ext) {
  return CONTENT_TYPES[String(ext || "").toLowerCase().replace(/^\./, "")] || "application/octet-stream";
}

export function contentTypeForFile(filePath) {
  return contentTypeForExt(extOfName(filePath));
}

/**
 * Content-Type → extension (reverse lookup in the table above, taking the first match for the same
 * type); returns an empty string if unrecognized. Used when writing to disk during on-demand pull.
 */
export function extForContentType(contentType) {
  const type = String(contentType || "").split(";")[0].trim().toLowerCase();
  for (const [ext, t] of Object.entries(CONTENT_TYPES)) if (t === type) return ext;
  return "";
}

/**
 * Index file: out/media/index.json. Not fatal if lost: falls back to scanning the directory if
 * not found.
 */
function indexPath(root) {
  return path.join(mediaDir(root), "index.json");
}

const indexCache = new Map();

export async function readMediaIndex(root) {
  const cached = indexCache.get(root);
  if (cached) return cached;
  let parsed = {};
  try {
    const text = await fs.readFile(indexPath(root), "utf8");
    const raw = JSON.parse(text);
    if (raw && typeof raw === "object" && raw.items && typeof raw.items === "object") parsed = raw.items;
  } catch { /* Missing index defaults to an empty index */ }
  indexCache.set(root, parsed);
  return parsed;
}

export async function writeMediaIndex(root, hash, entry) {
  const index = await readMediaIndex(root);
  index[hash] = entry;
  try {
    await fs.mkdir(mediaDir(root), { recursive: true });
    await fs.writeFile(indexPath(root), JSON.stringify({ version: 1, items: index }, null, 2));
  } catch (err) {
    console.warn("[media] Failed to write index", err);
  }
}

/**
 * Remove an entry from the index (the file was deleted, e.g. the pre-remux copy); does nothing if
 * absent.
 */
export async function forgetMediaIndex(root, hash) {
  const index = await readMediaIndex(root);
  if (!(hash in index)) return;
  delete index[hash];
  try {
    await fs.writeFile(indexPath(root), JSON.stringify({ version: 1, items: index }, null, 2));
  } catch (err) {
    console.warn("[media] Failed to write index", err);
  }
}

async function exists(file) {
  try { await fs.stat(file); return true; } catch { return false; }
}

/**
 * Hash → file in the local content store. Three paths: URL with extension → index → directory scan
 * (recoverable if the index is lost). Returns null if not found (the read route then hands over to
 * on-demand pull; see server/lib/media-pull.mjs).
 */
export async function resolveHashFile(root, hash, ext) {
  const key = String(hash || "").toLowerCase();
  if (!isMediaHash(key)) return null;
  const dir = mediaDir(root);
  const visible = async (file) => await exists(file) && (!projectScope(root) || await projectScope(root).projectFileAccepted(file));
  if (ext) {
    const direct = path.join(dir, `${key}.${ext.toLowerCase()}`);
    if (await visible(direct)) return direct;
  }
  const index = await readMediaIndex(root);
  const entry = index[key];
  if (entry?.file) {
    const file = path.join(dir, sanitizeFilename(entry.file));
    if (await visible(file)) return file;
  }
  try {
    const names = await fs.readdir(dir);
    for (const hit of names) {
      if (!(hit.toLowerCase() === key || hit.toLowerCase().startsWith(key + "."))) continue;
      if (projectScope(root) && !/^[a-f0-9]{64}(?:\.[a-z0-9]+)?$/i.test(hit)) continue;
      if (!await visible(path.join(dir, hit))) continue;
      // If missing from the index, backfill it on the spot so scanning is not needed next time
      indexCache.set(root, { ...index, [key]: { file: hit, ext: extOfName(hit), contentType: contentTypeForFile(hit) } });
      return path.join(dir, hit);
    }
  } catch { /* Directory does not exist yet */ }
  return null;
}

/**
 * Which of these hashes are already fully stored in the local content store (the prefetch queue in
 * A1 step 5 queries this same endpoint).
 */
export async function localHashes(root, hashes) {
  const out = [];
  for (const h of hashes) {
    if (!isMediaHash(h)) continue;
    if (await resolveHashFile(root, h)) out.push(h.toLowerCase());
  }
  return out;
}

/** Compute sha256 once for files already on disk (streaming, constant memory) */
export async function hashFile(filePath) {
  const digest = crypto.createHash("sha256");
  await pipeline(createReadStream(filePath), digest);
  return digest.digest("hex");
}

/**
 * Parse Range header. Only accepts single-range `bytes=a-b` / `bytes=a-` / `bytes=-n` (suffix);
 * returns null if unrecognized (treated as without Range, returns whole file 200),
 * and returns "unsatisfiable" (returns 416) if falling outside the file.
 * Ends exceeding the file are clamped to the last byte per RFC 9110.
 * Valid `bytes=a-b` behaves byte-for-byte identical to the original behavior.
 */
export function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || "").trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
  let start, end;
  if (m[1] === "") {
    const n = parseInt(m[2], 10);
    if (n === 0) return "unsatisfiable";
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = parseInt(m[1], 10);
    end = m[2] === "" ? size - 1 : Math.min(parseInt(m[2], 10), size - 1);
  }
  if (start >= size || end < start) return "unsatisfiable";
  return { start, end };
}

/**
 * Send a file (whole file or a Range).
 *
 * Open the file first, get its size on this handle, and read from the same handle: previously it
 * ran `stat` first then opened a read stream by path. If the file disappeared between the two steps
 * (assets cleared, content store directory changed, files deleted in tests), nothing caught the
 * read stream `error`, crashing the entire editor process: all subsequent requests on the page
 * became `Failed to fetch`.
 * Now returns 404 if it cannot be opened; if deleted after opening, the handle can still be read
 * to completion; errors midway only abort this single response.
 */
export async function serveFile(filePath, req, res) {
  const ownedLease = mediaContext.getStore()?.lease, finish = ownedLease?.hold();
  let handle = null;
  try {
    handle = await fs.open(filePath, "r");
    ownedLease?.trackHandle(handle);
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("not a file");
    const range = req.headers.range ? parseRange(req.headers.range, stat.size) : null;
    const contentType = contentTypeForFile(filePath);
    const head = req.method === "HEAD";
    const lease = mediaContext.getStore()?.lease;
    if (lease && (path.basename(filePath).startsWith(".") || filePath.endsWith(".project-publication.json") || /\.[0-9a-f-]{36}\.backup$/i.test(filePath))) throw Object.assign(new Error("project-publication-private"), { status: 404 });
    if (lease && !await projectScope(mediaContext.getStore().root).projectFileAccepted(filePath)) throw Object.assign(new Error("project-publication-pending"), { status: 404 });
    if (lease) { await lease.assert(); res.setHeader("Cache-Control", "no-store"); }
    if (res.destroyed) return;
    // Last-Modified: for migration-period assets without a content hash, the frame pipeline stamps
    // based on `HEAD` Content-Length + Last-Modified (server/lib/media-stamp.mjs),
    // instead of stat-ing this directory itself
    const lastModified = stat.mtime.toUTCString();
    const send = (opts) => {
      const stream = handle.createReadStream(opts); // Stream closes the handle itself on completion or error
      handle = null;
      mediaContext.getStore()?.lease.track(stream);
      stream.on("error", () => { res.destroy(); });
      res.on("close", () => { stream.destroy(); });
      stream.pipe(res);
    };

    if (range === "unsatisfiable") {
      res.writeHead(416, { "Content-Range": `bytes */${stat.size}`, "Accept-Ranges": "bytes" });
      return res.end();
    }
    if (range) {
      const { start, end } = range;
      res.writeHead(206, {
        "Content-Range": `bytes ${start}-${end}/${stat.size}`,
        "Accept-Ranges": "bytes",
        "Content-Length": (end - start) + 1,
        "Content-Type": contentType,
        "Last-Modified": lastModified,
      });
      if (head) return res.end();
      send({ start, end });
    } else {
      res.writeHead(200, {
        "Content-Length": stat.size,
        "Content-Type": contentType,
        "Accept-Ranges": "bytes",
        "Last-Modified": lastModified,
      });
      if (head) return res.end();
      send();
    }
  } catch (err) {
    if (res.headersSent) { res.destroy(); return; }
    // Only return 404 when "the file genuinely does not exist"; return 500 for no read permission,
    // disk errors, etc.: the page uses this to determine missing assets, and read failures must not be
    // reported as nonexistent
    const absent = ABSENT_CODES.has(err?.code);
    res.statusCode = err?.status ?? (absent || !err?.code ? 404 : 500);
    if (absent) res.setHeader(MEDIA_VERDICT_HEADER, "absent");
    res.end(res.statusCode === 404 ? "Not found" : "Media read failed");
  } finally {
    await handle?.close().catch(() => {});
    finish?.();
  }
}
