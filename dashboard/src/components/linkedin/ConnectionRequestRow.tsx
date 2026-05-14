"use client";

import * as React from "react";
import { Button } from "@/components/ui/primitives";
import { Avatar } from "./Avatar";

export type ConnectionRequestData = {
  id: string;
  initials: string;
  name: string;
  role: string;
};

export type ConnectionRequestRowProps = {
  request: ConnectionRequestData;
  disabled?: boolean;
};

export function ConnectionRequestRow({
  request,
  disabled,
}: ConnectionRequestRowProps) {
  const [notice, setNotice] = React.useState<string | null>(null);
  return (
    <div className="border-b border-border-soft px-4 py-3.5 last:border-b-0">
      <div className="grid grid-cols-[40px_1fr_auto_auto] gap-2.5 items-center">
        <Avatar initials={request.initials} />
        <div className="min-w-0">
          <div className="text-[13px] font-bold text-ink truncate">
            {request.name}
          </div>
          <div className="font-mono text-[11px] text-ink-mute truncate">
            {request.role}
          </div>
        </div>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => setNotice("Skipped locally for this view. No campaign file was changed.")}
        >
          Skip
        </Button>
        <Button
          size="sm"
          variant="primary"
          disabled={disabled}
          onClick={() => setNotice("Use campaign dry-run/real sender controls for LinkedIn requests. This row did not send anything.")}
        >
          Send
        </Button>
      </div>
      {notice ? (
        <div className="mt-2 font-mono text-[11px] text-ink-soft">{notice}</div>
      ) : null}
    </div>
  );
}
