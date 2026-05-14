import { NextResponse } from "next/server";
import { ensureBooted } from "@/server/boot";
import { withRouteAuth } from "@/lib/route-auth";
import {
  git,
  gitStatusPayload,
  sanitizeGitPaths,
} from "@/lib/git-ops";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withRouteAuth(async () => {
  await ensureBooted();
  return NextResponse.json(await gitStatusPayload());
});

interface PostBody {
  op?: "commit" | "push" | "pull" | "diff" | "add" | "status";
  command?: "status";
  message?: string;
  paths?: string[];
}

export const POST = withRouteAuth(async (req) => {
  await ensureBooted();
  const body = (await req.json().catch(() => ({}))) as PostBody;
  const op = body.op ?? (body.command === "status" ? "status" : undefined);
  const paths = sanitizeGitPaths(body.paths);
  switch (op) {
    case "status":
      return NextResponse.json(await gitStatusPayload());
    case "add": {
      const r = await git(["add", "-A", "--", ...paths]);
      return NextResponse.json({ ok: r.ok, out: r.out, err: r.err });
    }
    case "commit": {
      const msg = (body.message ?? "").trim() || "openclaw self-edit";
      // BUG_AUDIT #007: previous implementation always ran `git add -A`
      // which swept up unrelated working-tree changes. Require explicit
      // sanitized paths and stage only those.
      if (paths.length === 0) {
        return NextResponse.json(
          {
            ok: false,
            step: "add",
            err: "commit requires explicit paths[] (each non-flag, no NUL)",
          },
          { status: 400 },
        );
      }
      const add = await git(["add", "--", ...paths]);
      if (!add.ok) return NextResponse.json({ ok: false, step: "add", err: add.err }, { status: 500 });
      const c = await git(["commit", "-m", msg, "--", ...paths]);
      return NextResponse.json({ ok: c.ok, out: c.out, err: c.err });
    }
    case "push": {
      const r = await git(["push"]);
      return NextResponse.json({ ok: r.ok, out: r.out, err: r.err });
    }
    case "pull": {
      const r = await git(["pull", "--rebase"]);
      return NextResponse.json({ ok: r.ok, out: r.out, err: r.err });
    }
    case "diff": {
      const r = await git(["diff", "HEAD", "--", ...paths]);
      return NextResponse.json({ ok: r.ok, out: r.out.slice(0, 60_000), err: r.err });
    }
    default:
      return NextResponse.json({ error: "unknown op" }, { status: 400 });
  }
});
