"use client";
import * as React from "react";
import { Card, CardContent } from "@/components/ui/primitives";

export function EmptyState() {
  return (
    <Card data-empty-state>
      <CardContent>
        <p className="font-mono text-xs uppercase tracking-wider text-ink-mute">
          No responses yet — nothing to rank. The AI review will regenerate
          automatically once replies start coming in.
        </p>
      </CardContent>
    </Card>
  );
}
