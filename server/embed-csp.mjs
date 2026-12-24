/**
 * Lightweight Connect/Vite middleware that attaches a `Content-Security-Policy`
 * `frame-ancestors` header to HTML/document responses when no CSP header is
 * already present.
 *
 * Skips requests proxied through the desktop stage ports (`viaStagePort(req)`),
 * because the editor embeds stage iframes on `port+1` / `port+2` (cross-origin
 * relative to the editor port).
 */
import { viaStagePort } from "./http-guard.mjs";

function isHtmlContentType(value) {
  const text = Array.isArray(value) ? value.join(",") : String(value ?? "");
  return /^\s*text\/html\b/i.test(text);
}

function findHeaderInArg(headersArg, lowerName) {
  if (!headersArg) return undefined;
  if (Array.isArray(headersArg)) {
    for (let i = 0; i + 1 < headersArg.length; i += 2) {
      if (String(headersArg[i]).toLowerCase() === lowerName) {
        return headersArg[i + 1];
      }
    }
    return undefined;
  }
  if (typeof headersArg === "object") {
    for (const [k, v] of Object.entries(headersArg)) {
      if (k.toLowerCase() === lowerName) return v;
    }
  }
  return undefined;
}

function getEffectiveHeader(res, headersArg, lowerName) {
  const fromArg = findHeaderInArg(headersArg, lowerName);
  if (fromArg !== undefined) return fromArg;
  return typeof res.getHeader === "function" ? res.getHeader(lowerName) : undefined;
}

export function createFrameAncestorsMiddleware(cspValue) {
  return (req, res, next) => {
    if (viaStagePort(req)) return next();

    let applied = false;
    const origWriteHead = typeof res.writeHead === "function" ? res.writeHead.bind(res) : null;
    const origWrite = typeof res.write === "function" ? res.write.bind(res) : null;
    const origEnd = typeof res.end === "function" ? res.end.bind(res) : null;

    const shouldApply = (headersArg) => {
      if (applied || res.headersSent) return false;
      applied = true;
      if (getEffectiveHeader(res, headersArg, "content-security-policy") !== undefined) return false;
      const contentType = getEffectiveHeader(res, headersArg, "content-type");
      return isHtmlContentType(contentType);
    };

    if (origWriteHead) {
      res.writeHead = (...args) => {
        // Node writeHead signatures: (statusCode, headers?) or (statusCode, statusMessage, headers?)
        const headersIdx = typeof args[1] === "string" ? 2 : 1;
        const headersArg = args[headersIdx];
        if (shouldApply(headersArg)) {
          if (Array.isArray(headersArg)) {
            args[headersIdx] = [...headersArg, "Content-Security-Policy", cspValue];
          } else if (typeof res.setHeader === "function") {
            res.setHeader("Content-Security-Policy", cspValue);
          }
        }
        return origWriteHead(...args);
      };
    }

    if (origWrite) {
      res.write = (...args) => {
        if (shouldApply(undefined) && typeof res.setHeader === "function") {
          res.setHeader("Content-Security-Policy", cspValue);
        }
        return origWrite(...args);
      };
    }

    if (origEnd) {
      res.end = (...args) => {
        if (shouldApply(undefined) && typeof res.setHeader === "function") {
          res.setHeader("Content-Security-Policy", cspValue);
        }
        return origEnd(...args);
      };
    }

    next();
  };
}
