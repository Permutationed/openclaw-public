import { NextResponse } from "next/server";
import { promises as fs } from "node:fs";
import { extname, resolve, sep } from "node:path";
import { env } from "@/lib/env";
import { requireRouteAuth } from "@/lib/route-auth";
import { respondError } from "@/lib/route-helpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Serve files from a small set of trusted prefixes only — chat MEDIA: tags
// land here, screenshots from peekaboo, codex puppet captures, etc.
const ALLOWED_PREFIXES = [
  resolve(env.RUNS_DIR),
  resolve(env.HOME, "Documents", "openclaw-runs"),
  resolve(env.HOME, ".openclaw", "dashboard", "channels"),
  resolve(env.HOME, ".openclaw", "logs"),
];

// SVG intentionally omitted: even from allowlisted prefixes (which are
// user-writable on the operator's box), serving image/svg+xml from a
// same-origin route lets a crafted file ship inline <script> via XSS.
// PNG-only attachments + screenshots cover the real use cases.
const MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
};
const MAX_FILE_BYTES = 4 * 1024 * 1024; // 4 MB

export async function GET(request: Request) {
  const guard = requireRouteAuth(request);
  if (!guard.ok) return guard.response;
  const url = new URL(request.url);
  const path = url.searchParams.get("path");
  if (!path) return NextResponse.json({ error: "missing path" }, { status: 400 });

  // Resolve symlinks BEFORE allowlist check so a planted symlink under an
  // allowed prefix can't escape (LFI). All FS calls go through fs.promises
  // so we never block the event loop on disk I/O (closes BUG_AUDIT #054).
  const abs = resolve(path);
  let real: string;
  try {
    real = await fs.realpath(abs);
  } catch {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  const allowed = ALLOWED_PREFIXES.some(
    (p) => real === p || real.startsWith(p + sep),
  );
  if (!allowed) {
    return NextResponse.json({ error: "path not allowed" }, { status: 403 });
  }

  const ext = extname(real).toLowerCase();
  const mime = MIME[ext];
  if (!mime) {
    return NextResponse.json({ error: "unsupported file type" }, { status: 415 });
  }

  // BUG_AUDIT #054: stat AND read must operate on the same fd. The old
  // code did two separate path lookups for stat and read; a writable
  // allowlisted file could be swapped between the size check and the
  // read (TOCTOU). Now we open once, stat the open fd, and read from
  // that same handle so a swap-after-open cannot change what we serve.
  let fh: Awaited<ReturnType<typeof fs.open>>;
  try {
    fh = await fs.open(real, "r");
  } catch (err) {
    return respondError(404, "not found", err);
  }
  try {
    const stats = await fh.stat();
    if (!stats.isFile()) {
      return NextResponse.json({ error: "not a file" }, { status: 404 });
    }
    if (stats.size > MAX_FILE_BYTES) {
      return NextResponse.json({ error: "file too large" }, { status: 413 });
    }
    // Bound the read at the stat-observed size — even if the underlying
    // file grows mid-read (e.g. an open log), we only emit the bytes the
    // fd was observed to hold.
    const buf = Buffer.alloc(stats.size);
    const { bytesRead } = await fh.read(buf, 0, stats.size, 0);
    const body = bytesRead === stats.size ? buf : buf.subarray(0, bytesRead);
    return new Response(new Uint8Array(body), {
      status: 200,
      headers: {
        "Content-Type": mime,
        "Cache-Control": "private, max-age=300",
      },
    });
  } catch (err) {
    // BUG_AUDIT #055: previously returned the raw filesystem error
    // (which leaks absolute paths and OS-specific syscall detail)
    // verbatim. Log internally; return a generic 404.
    return respondError(404, "not found", err);
  } finally {
    await fh.close().catch(() => { /* best-effort */ });
  }
}
