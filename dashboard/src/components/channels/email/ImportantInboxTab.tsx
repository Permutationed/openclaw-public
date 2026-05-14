"use client";
import * as React from "react";
import { DraftMakerCard } from "./DraftMakerCard";
import { ActiveDraftCard, type SendPayload } from "./ActiveDraftCard";
import { ToDoTodayCard } from "./ToDoTodayCard";
import type { DraftResponse } from "@/lib/email/draft-maker";
import type { TodoAction } from "@/lib/email/todo";

/**
 * ImportantInboxTab — orchestrator for the new email page's Important Inbox
 * surface. Wires together three cards:
 *   - DraftMakerCard   (compose by typing a free-form prompt)
 *   - ActiveDraftCard  (edit + send the generated draft)
 *   - ToDoTodayCard    (ranked actions; clicking one auto-feeds DraftMaker)
 *
 * The orchestrator owns the network calls so the cards stay
 * presentational. State machine is intentionally tiny: at most one
 * `activeDraft` at a time, with `lastPrompt` retained for Regenerate.
 */

interface DraftMakerInput {
  prompt: string;
  threadId?: string;
  recipientEmail?: string;
  recipientName?: string;
  fromAccount?: string;
}

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    let msg = `${url} returned ${res.status}`;
    try {
      const data = (await res.json()) as { error?: string };
      if (data?.error) msg = data.error;
    } catch {
      // ignore
    }
    throw new Error(msg);
  }
  return (await res.json()) as T;
}

export function ImportantInboxTab() {
  const [activeDraft, setActiveDraft] = React.useState<DraftResponse | null>(
    null,
  );
  const [lastPrompt, setLastPrompt] = React.useState<DraftMakerInput | null>(
    null,
  );

  const [todoActions, setTodoActions] = React.useState<TodoAction[]>([]);
  const [todoLoading, setTodoLoading] = React.useState<boolean>(true);
  const [todoError, setTodoError] = React.useState<string | undefined>(
    undefined,
  );
  const [draftActionError, setDraftActionError] = React.useState<
    string | undefined
  >(undefined);

  // BUG_AUDIT #066: callDraftMaker awaits postJson then setLastPrompt /
  // setActiveDraft. If the user navigates away while the request is in
  // flight, the late resolve would setState on an unmounted component
  // and (worse) commit the draft to a stale tab instance. Mount flag flips
  // on unmount; every setState after the await is guarded by it.
  const aliveRef = React.useRef(true);
  React.useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  // Fetch /api/email/todo on mount.
  React.useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/email/todo", { method: "GET" });
        if (!res.ok) {
          let msg = "todo fetch failed";
          try {
            const data = (await res.json()) as { error?: string };
            if (data?.error) msg = data.error;
          } catch {
            // ignore
          }
          throw new Error(msg);
        }
        const data = (await res.json()) as { actions: TodoAction[] };
        if (!cancelled) {
          setTodoActions(data.actions ?? []);
          setTodoError(undefined);
          setDraftActionError(undefined);
        }
      } catch (err) {
        if (!cancelled) {
          setTodoError((err as Error).message || "todo fetch failed");
        }
      } finally {
        if (!cancelled) setTodoLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Shared draft-maker call. Surfaces errors back to the caller so the
  // DraftMakerCard can render its inline error pill.
  const callDraftMaker = React.useCallback(
    async (input: DraftMakerInput): Promise<DraftResponse> => {
      const draft = await postJson<DraftResponse>(
        "/api/email/draft-maker",
        input,
      );
      // BUG_AUDIT #066 — if the tab unmounted between the POST and its
      // resolution, abandon the result. Return it anyway so callers that
      // wanted the value (e.g. for chaining) still get one.
      if (!aliveRef.current) return draft;
      setLastPrompt(input);
      setActiveDraft(draft);
      return draft;
    },
    [],
  );

  // DraftMakerCard's onDraft contract: receives `{ prompt }`, returns the
  // DraftResponse. We forward to callDraftMaker which also stores the prompt
  // for Regenerate.
  const handleMakeDraft = React.useCallback(
    async (req: { prompt: string }): Promise<DraftResponse> => {
      return await callDraftMaker({ prompt: req.prompt });
    },
    [callDraftMaker],
  );

  // ActiveDraftCard handlers
  const handleClear = React.useCallback(() => {
    setActiveDraft(null);
  }, []);

  const handleRegenerate = React.useCallback(async () => {
    if (!lastPrompt) return;
    await callDraftMaker(lastPrompt);
  }, [callDraftMaker, lastPrompt]);

  const handleSend = React.useCallback(
    async (
      payload: SendPayload,
    ): Promise<{ ok: boolean; error?: string }> => {
      try {
        const res = await fetch("/api/email/draft-maker/send", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          error?: string;
        };
        if (res.ok && data.ok !== false) {
          setActiveDraft(null);
          return { ok: true };
        }
        return {
          ok: false,
          error: data.error ?? `send failed (status ${res.status})`,
        };
      } catch (err) {
        return { ok: false, error: (err as Error).message || "send failed" };
      }
    },
    [],
  );

  const handleSaveDraft = React.useCallback(
    async (
      payload: SendPayload,
    ): Promise<{ ok: boolean; error?: string }> => {
      try {
        const res = await fetch("/api/email/draft-maker/send", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            to: payload.to,
            subject: payload.subject,
            body: payload.body,
            fromAccount: payload.fromAccount,
            sendMode: { kind: "draft" },
          }),
        });
        const json = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          error?: string;
        };
        if (!res.ok || json.ok === false) {
          return {
            ok: false,
            error: json.error ?? `HTTP ${res.status}`,
          };
        }
        // Draft saved successfully — clear the active draft so the user
        // returns to the chat surface.
        setActiveDraft(null);
        return { ok: true };
      } catch (err) {
        return {
          ok: false,
          error: (err as Error).message ?? "save draft failed",
        };
      }
    },
    [],
  );

  // ToDoTodayCard handlers
  const handleGenerateFromTodo = React.useCallback(
    async (action: TodoAction) => {
      const prompt = `Reply to this email: ${action.title}\n\n${action.reasoning}`;
      setDraftActionError(undefined);
      try {
        await callDraftMaker({
          prompt,
          threadId: action.threadId,
          recipientEmail: action.toEmail,
          recipientName: action.toName,
          fromAccount: action.fromAccount,
        });
      } catch (err) {
        setDraftActionError(
          (err as Error).message || "draft generation failed",
        );
      }
    },
    [callDraftMaker],
  );

  const handleSendTimes = React.useCallback(
    async (action: TodoAction) => {
      const prompt = `Find a time to meet — propose 2-3 slots from my calendar. Reply to this email: ${action.title}\n\n${action.reasoning}`;
      setDraftActionError(undefined);
      try {
        await callDraftMaker({
          prompt,
          threadId: action.threadId,
          recipientEmail: action.toEmail,
          recipientName: action.toName,
          fromAccount: action.fromAccount,
        });
      } catch (err) {
        setDraftActionError(
          (err as Error).message || "draft generation failed",
        );
      }
    },
    [callDraftMaker],
  );

  return (
    <div className="px-7 py-6 space-y-4">
      {!activeDraft ? (
        <DraftMakerCard onDraft={handleMakeDraft} />
      ) : (
        <ActiveDraftCard
          draft={activeDraft}
          onClear={handleClear}
          onRegenerate={handleRegenerate}
          onSend={handleSend}
          onSaveDraft={handleSaveDraft}
        />
      )}
      <ToDoTodayCard
        actions={todoActions}
        loading={todoLoading}
        error={todoError ?? draftActionError}
        onGenerateDraft={handleGenerateFromTodo}
        onSendTimes={handleSendTimes}
      />
    </div>
  );
}
