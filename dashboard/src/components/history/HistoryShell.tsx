import * as React from "react";
import { HistoryTabs, type HistoryTab } from "./HistoryTabs";

export function HistoryShell({
  active,
  children,
}: {
  active: HistoryTab;
  children: React.ReactNode;
}) {
  return (
    <div>
      <HistoryTabs active={active} />
      <div>{children}</div>
    </div>
  );
}
