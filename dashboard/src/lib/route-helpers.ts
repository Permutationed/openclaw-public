/**
 * Shared route helpers used by API route handlers under
 * `src/app/api/**`. The three exports here close a wide cluster of
 * BUG_AUDIT findings:
 *
 *   - `respondError`: stop leaking raw exception messages (which can
 *     include absolute paths, host names, or vendor-specific error
 *     strings) into HTTP responses. Closes #055, #057, #058, #060,
 *     #062, #082, #083 and the same pattern in #013 (audit failures
 *     should not surface as 500s when the side effect already
 *     succeeded).
 *
 *   - `boundedJsonBody`: pre-flight Content-Length, cap the actual
 *     read, then JSON.parse with optional structural validation.
 *     Stops a single rogue caller from buffering arbitrary memory
 *     (closes #065, #066, #069, #074, #077, #078, #080).
 *
 *   - `boundedTextBody`: same streaming guard as `boundedJsonBody`
 *     but returns raw decoded UTF-8 text instead of parsed JSON.
 *     Used by the text/csv branch of the channels-source-import
 *     route (closes BUG_AUDIT #009).
 *
 *   - `fetchWithTimeout`: wrap `fetch` in an AbortController so a
 *     hung upstream can't pin a route handler open forever.
 *
 * These helpers are intentionally *small* and *side-effect free* so
 * route handlers can compose them without pulling in heavier
 * machinery. Tests live in `src/lib/__tests__/route-helpers.test.ts`.
 */

import { NextResponse } from "next/server";

/**
 * Return a JSON error response with a public-safe message. The
 * `internal` value is logged to stderr so operators retain the
 * detailed failure cause; only the curated `publicMessage` reaches
 * the wire.
 *
 * Use this everywhere a route currently does
 * `NextResponse.json({error: (e as Error).message}, ...)` — those
 * callers leak filesystem paths, internal hostnames, vendor
 * Playwright stack frames, etc.
 */
export function respondError(
  status: number,
  publicMessage: string,
  internal?: unknown,
): NextResponse {
  if (internal !== undefined) {
    try {
      const detail =
        internal instanceof Error
          ? `${internal.name}: ${internal.message}${internal.stack ? `\n${internal.stack}` : ""}`
          : typeof internal === "string"
            ? internal
            : JSON.stringify(internal);
      // tag with status so log search can correlate
      console.warn(`[route-error ${status}] ${publicMessage} :: ${detail}`);
    } catch {
      console.warn(`[route-error ${status}] ${publicMessage} :: <unstringifiable>`);
    }
  }
  return NextResponse.json({ error: publicMessage }, { status });
}

/**
 * Bounded JSON body reader.
 *
 *  1. Pre-flight: if `Content-Length` is set and exceeds `maxBytes`,
 *     reject with 413 BEFORE reading the body. This is the cheap
 *     path — rogue callers that telegraph their size are stopped
 *     immediately.
 *
 *  2. Stream guard: read the body via `req.body.getReader()` with a
 *     running byte counter and cancel the read as soon as the
 *     accumulated bytes exceed `maxBytes`. A chunked POST with a
 *     missing/lying `Content-Length` cannot OOM us anymore — we
 *     never buffer more than the cap + one in-flight chunk.
 *     Closes BUG_AUDIT #005.
 *
 *  3. Parse: `JSON.parse(text)`. Returns 400 on invalid JSON.
 *
 *  4. Optional `validate` predicate runs against the parsed value;
 *     non-matching shapes return 400 with a generic message.
 *
 * Returns a discriminated union so callers don't need a try/catch.
 */
export interface BoundedJsonBodyOk<T> {
  ok: true;
  body: T;
}
export interface BoundedJsonBodyErr {
  ok: false;
  status: number;
  error: string;
}

export async function boundedJsonBody<T = unknown>(
  req: Request,
  maxBytes: number,
  validate?: (x: unknown) => x is T,
): Promise<BoundedJsonBodyOk<T> | BoundedJsonBodyErr> {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    return { ok: false, status: 500, error: "invalid body size cap" };
  }

  const clHeader = req.headers.get("content-length");
  if (clHeader !== null) {
    const cl = Number(clHeader);
    if (!Number.isFinite(cl) || cl < 0) {
      return { ok: false, status: 400, error: "invalid Content-Length" };
    }
    if (cl > maxBytes) {
      return {
        ok: false,
        status: 413,
        error: `body too large (${cl} > ${maxBytes})`,
      };
    }
  }

  // Stream-read the body with a running byte counter. We cancel the
  // reader as soon as accumulated bytes exceed maxBytes — this is
  // the fix for BUG_AUDIT #005, which observed that `await
  // req.text()` buffered the full body BEFORE the cap check ran. A
  // multi-GB chunked POST with no truthful Content-Length could
  // exhaust memory before we ever got to compare against the cap.
  //
  // All `src/app/api/**` routes pin `runtime = "nodejs"`, so
  // `req.body.getReader()` is always available; we fall back to
  // `req.text()` only if some future caller hands us a synthetic
  // Request without a stream body.
  const chunks: Uint8Array[] = [];
  let byteLen = 0;
  const body = req.body;
  if (body) {
    const reader = body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        byteLen += value.byteLength;
        if (byteLen > maxBytes) {
          // Cancel the producer — do NOT keep pulling bytes we're
          // about to throw away. `cancel()` signals the upstream to
          // stop sending; errors from it are best-effort.
          try {
            await reader.cancel();
          } catch {
            /* best-effort */
          }
          return {
            ok: false,
            status: 413,
            error: `body too large (${byteLen} > ${maxBytes})`,
          };
        }
        chunks.push(value);
      }
    } catch (err) {
      try {
        await reader.cancel();
      } catch {
        /* best-effort */
      }
      return {
        ok: false,
        status: 400,
        error: `failed to read body: ${(err as Error).message ?? "unknown"}`,
      };
    } finally {
      try {
        reader.releaseLock();
      } catch {
        /* lock may already be released after cancel() */
      }
    }
  } else {
    // No streaming body on this Request — fall back to text(). This
    // path is hit only by synthetic Requests in tests; production
    // routes always have a stream body.
    let text: string;
    try {
      text = await req.text();
    } catch (err) {
      return {
        ok: false,
        status: 400,
        error: `failed to read body: ${(err as Error).message ?? "unknown"}`,
      };
    }
    const encoded = new TextEncoder().encode(text);
    if (encoded.byteLength > maxBytes) {
      return {
        ok: false,
        status: 413,
        error: `body too large (${encoded.byteLength} > ${maxBytes})`,
      };
    }
    chunks.push(encoded);
    byteLen = encoded.byteLength;
  }

  // Reassemble the streamed chunks into a single buffer and decode
  // as UTF-8. JSON bodies are always UTF-8 per RFC 8259 §8.1.
  let text: string;
  try {
    const merged = new Uint8Array(byteLen);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    text = new TextDecoder("utf-8", { fatal: false }).decode(merged);
  } catch (err) {
    return {
      ok: false,
      status: 400,
      error: `failed to read body: ${(err as Error).message ?? "unknown"}`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, status: 400, error: "invalid JSON" };
  }

  if (validate && !validate(parsed)) {
    return { ok: false, status: 400, error: "invalid body shape" };
  }
  // When no validate is provided, treat the parsed value as T (caller responsibility).
  return { ok: true, body: parsed as T };
}

/**
 * Bounded text body reader.
 *
 * Same byte-streaming guard as `boundedJsonBody` (Content-Length
 * preflight + per-chunk byte counter + reader.cancel at cap) but
 * skips the JSON.parse / validate steps and returns the raw decoded
 * UTF-8 text. Closes BUG_AUDIT #009: the text/csv branch of
 * `/api/channels/[channel]/source/import` previously called
 * `await req.text()` before measuring bytes, so a multi-MB chunked
 * CSV with a missing/lying Content-Length could buffer arbitrary
 * memory before the post-read length check ran.
 *
 * Returns a discriminated union for the same try/catch-free ergonomics
 * as `boundedJsonBody`.
 */
export interface BoundedTextBodyOk {
  ok: true;
  text: string;
}
export interface BoundedTextBodyErr {
  ok: false;
  status: number;
  error: string;
}

export async function boundedTextBody(
  req: Request,
  maxBytes: number,
): Promise<BoundedTextBodyOk | BoundedTextBodyErr> {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    return { ok: false, status: 500, error: "invalid body size cap" };
  }

  const clHeader = req.headers.get("content-length");
  if (clHeader !== null) {
    const cl = Number(clHeader);
    if (!Number.isFinite(cl) || cl < 0) {
      return { ok: false, status: 400, error: "invalid Content-Length" };
    }
    if (cl > maxBytes) {
      return {
        ok: false,
        status: 413,
        error: `body too large (${cl} > ${maxBytes})`,
      };
    }
  }

  // Stream-read the body with a running byte counter, cancelling the
  // reader as soon as accumulated bytes exceed maxBytes. Mirrors the
  // post-#005 boundedJsonBody implementation; rationale identical.
  const chunks: Uint8Array[] = [];
  let byteLen = 0;
  const body = req.body;
  if (body) {
    const reader = body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        byteLen += value.byteLength;
        if (byteLen > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            /* best-effort */
          }
          return {
            ok: false,
            status: 413,
            error: `body too large (${byteLen} > ${maxBytes})`,
          };
        }
        chunks.push(value);
      }
    } catch (err) {
      try {
        await reader.cancel();
      } catch {
        /* best-effort */
      }
      return {
        ok: false,
        status: 400,
        error: `failed to read body: ${(err as Error).message ?? "unknown"}`,
      };
    } finally {
      try {
        reader.releaseLock();
      } catch {
        /* lock may already be released after cancel() */
      }
    }
  } else {
    // No streaming body — fall back to text(). Only hit by synthetic
    // Requests in tests; production routes always stream.
    let text: string;
    try {
      text = await req.text();
    } catch (err) {
      return {
        ok: false,
        status: 400,
        error: `failed to read body: ${(err as Error).message ?? "unknown"}`,
      };
    }
    const encoded = new TextEncoder().encode(text);
    if (encoded.byteLength > maxBytes) {
      return {
        ok: false,
        status: 413,
        error: `body too large (${encoded.byteLength} > ${maxBytes})`,
      };
    }
    chunks.push(encoded);
    byteLen = encoded.byteLength;
  }

  // Reassemble and decode as UTF-8. CSV files emitted by spreadsheets
  // are conventionally UTF-8 (or US-ASCII, a UTF-8 subset). `fatal:
  // false` matches boundedJsonBody: invalid byte sequences become U+FFFD
  // rather than throwing — callers can still validate the structure.
  try {
    const merged = new Uint8Array(byteLen);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    const text = new TextDecoder("utf-8", { fatal: false }).decode(merged);
    return { ok: true, text };
  } catch (err) {
    return {
      ok: false,
      status: 400,
      error: `failed to read body: ${(err as Error).message ?? "unknown"}`,
    };
  }
}

/**
 * `fetch` with an AbortController-backed timeout. Routes that call
 * out to other services (gateway, gbrain, perplexity, etc.) must
 * always cap their wait so a wedged upstream can't pin the handler.
 *
 * The caller can still pass their own `signal` via `init` — we wire
 * the timeout into a fresh controller and forward `init.signal`'s
 * abort into ours so either source aborts the fetch.
 */
export async function fetchWithTimeout(
  url: string,
  init: RequestInit | undefined,
  timeoutMs: number,
): Promise<Response> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`invalid timeoutMs: ${timeoutMs}`);
  }
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs);
  if (init?.signal) {
    if (init.signal.aborted) {
      clearTimeout(t);
      ctrl.abort(init.signal.reason);
    } else {
      init.signal.addEventListener(
        "abort",
        () => ctrl.abort(init.signal?.reason),
        { once: true },
      );
    }
  }
  try {
    return await fetch(url, { ...(init ?? {}), signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}
