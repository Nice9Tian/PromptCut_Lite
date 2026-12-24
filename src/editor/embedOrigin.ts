/**
 * Pure, side-effect-free origin allowlist helpers for the embed postMessage
 * bridge and `Content-Security-Policy: frame-ancestors` header.
 *
 * Security invariants:
 *   - Allowed parent origins are NEVER read from URL query parameters.
 *   - By default, only `window.location.origin` (same-origin host shells, such
 *     as a reverse-proxied `/promptcut/` mount) is trusted.
 *   - Additional cross-origin parents must be explicitly configured on the
 *     server via `PROMPTCUT_EMBED_ORIGINS` (comma-separated `http://` or
 *     `https://` origins) and injected into the desktop build at startup.
 *   - Opaque `"null"` origins and wildcard `"*"` targets are always rejected.
 */

/** Normalize a single `http://` or `https://` origin; returns null if invalid. */
export function normalizeHttpOrigin(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "*" || trimmed.toLowerCase() === "null") return null;
  if (/\s/.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  if ((parsed.pathname !== "/" && parsed.pathname !== "") || parsed.search || parsed.hash) return null;
  if (!parsed.origin || parsed.origin === "null") return null;
  return parsed.origin;
}

/**
 * Parse comma-separated origin string or string list (e.g. `PROMPTCUT_EMBED_ORIGINS`)
 * into a deduplicated list of normalized `http://` / `https://` origins.
 */
export function parseEmbedOrigins(raw: unknown): string[] {
  const entries =
    typeof raw === "string"
      ? raw.split(",")
      : Array.isArray(raw)
        ? raw
        : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of entries) {
    const origin = normalizeHttpOrigin(entry);
    if (origin && !seen.has(origin)) {
      seen.add(origin);
      out.push(origin);
    }
  }
  return out;
}

/** Return the deduplicated list of trusted parent origins for this page. */
export function getAllowedParentOrigins(
  selfOrigin: unknown,
  configuredOrigins?: unknown,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const self = normalizeHttpOrigin(selfOrigin);
  if (self) {
    seen.add(self);
    out.push(self);
  }
  for (const origin of parseEmbedOrigins(configuredOrigins)) {
    if (!seen.has(origin)) {
      seen.add(origin);
      out.push(origin);
    }
  }
  return out;
}

/** Whether `origin` is allowed to send/receive embed bridge messages. */
export function isAllowedParentOrigin(
  origin: unknown,
  selfOrigin: unknown,
  configuredOrigins?: unknown,
): boolean {
  const normalized = normalizeHttpOrigin(origin);
  if (!normalized) return false;
  return getAllowedParentOrigins(selfOrigin, configuredOrigins).includes(normalized);
}

/**
 * Resolve the exact `targetOrigin` argument for `window.parent.postMessage`.
 * Never returns `"*"` or `"null"`. Prefers the verified `activeParentOrigin`
 * observed from a trusted incoming message, falling back to `selfOrigin` when
 * valid. Returns `null` if no valid target origin exists (caller must skip
 * sending the message).
 */
export function resolveParentTargetOrigin(
  activeParentOrigin: unknown,
  selfOrigin: unknown,
  configuredOrigins?: unknown,
): string | null {
  const active = normalizeHttpOrigin(activeParentOrigin);
  if (active && isAllowedParentOrigin(active, selfOrigin, configuredOrigins)) {
    return active;
  }
  return normalizeHttpOrigin(selfOrigin);
}

/** Build the `Content-Security-Policy` `frame-ancestors` directive value. */
export function buildFrameAncestorsCsp(configuredOrigins?: unknown): string {
  const extra = parseEmbedOrigins(configuredOrigins);
  return extra.length > 0 ? `frame-ancestors 'self' ${extra.join(" ")}` : "frame-ancestors 'self'";
}
