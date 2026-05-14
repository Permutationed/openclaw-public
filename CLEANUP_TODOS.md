# Cleanup TODOs — items deferred from prior consolidation sweeps

Items here are ambiguous or out-of-scope for a single audit pass but
worth tracking. Each entry explains the **what**, **why deferred**, and
**next step**.

> **Last reviewed:** 2026-05-11 (Plan F sweep). Two entries previously
> marked DONE (audit-doc consolidation, `safeNumber` dedup) were removed
> — their resolutions are captured in the underlying source files /
> git history. The credential-rotation prose moved to its own ops
> runbook so this file stays a shortlist.

---

## Credential rotation (security-critical)

**What:** Two real production credentials were committed to the
`<owner>/li-outbound` branch as `DEV_OPENCLAW_TOKEN` and
`DEV_LAMBDA_API_KEY` constants in `dashboard/src/lib/env.ts`. They were
removed from the consolidated tree (in favour of lazy keychain
resolvers) but remain in the git history of every branch that touched
that file.

**Status:** open. Operational, not code.

**Next step:** follow
[`docs/operations/credential-rotation.md`](docs/operations/credential-rotation.md).
That runbook rotates `OPENCLAW_TOKEN` and `LAMBDA_API_KEY` on the Mac
mini Keychain, restarts the dashboard, and verifies the new values are
in effect. **Owner: the operator (Mac mini).**

---

## Re-apply V8 heap_size_limit + macOS vm_stat memory pressure

**What:** During investigate-features, `dashboard/src/app/api/system/route.ts`
gained `heapLimitMB` (V8 `heap_size_limit`, the actual ceiling, not just
`heap_total`) and `pressurePct` (Darwin-aware `vm_stat`-derived
"available" memory) plus a 5 s vm_stat cache. The matching `MemoryCard.tsx`
bar logic gauged heap against the actual ceiling and the system bar
against real pressure. PR #7 (Slack huddle voice routing) landed on main
during the consolidation session and modified `system/route.ts` along a
different axis; the auto-merge took PR #7's simpler `SystemSnapshot`
shape. The `MemoryCard.tsx` conflict was therefore resolved in favour of
PR #7's simpler heap-vs-`heap_total` and raw `usedPct` rendering.

**Status:** open. Functional enhancement, not a bug — current heap
display reads correctly, just not against the V8 ceiling.

**Next step:** open a follow-up PR that re-introduces `heapLimitMB`
(from `v8.getHeapStatistics().heap_size_limit`) and `pressurePct`
(Darwin-only, parsed from `vm_stat`, 5 s cache) onto the current
`SystemSnapshot`, and switches `MemoryCard.tsx` back to bar against the
real ceiling and pressure number. Keep the defensive `safeNum` coercion
for partial-typed responses. Out of scope for tech-debt Plan F (no
matching BUG_AUDIT row).
