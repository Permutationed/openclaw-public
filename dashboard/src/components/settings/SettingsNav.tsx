"use client";
import { cn } from "@/lib/utils";
import { useRouter, useSearchParams } from "next/navigation";

export const SETTINGS_TABS = [
  { id: "appearance", label: "Appearance" },
  { id: "account", label: "Account" },
  { id: "channels", label: "Channels" },
  { id: "agents", label: "Agents" },
  { id: "memory", label: "Memory & Knowledge" },
  { id: "reconciliation", label: "Reconciliation" },
  { id: "api", label: "API & Gateway" },
  { id: "notifications", label: "Notifications" },
  { id: "keyboard", label: "Keyboard" },
  { id: "privacy", label: "Privacy" },
  { id: "advanced", label: "Advanced" },
] as const satisfies ReadonlyArray<{ id: string; label: string }>;

export type SettingsTab = (typeof SETTINGS_TABS)[number];
export type SettingsTabId = SettingsTab["id"];

export function SettingsNav({
  activeId,
  onPick,
}: {
  activeId: string;
  onPick?: (id: string) => void;
}) {
  const router = useRouter();
  const sp = useSearchParams();

  function setTab(id: string) {
    const params = new URLSearchParams(sp?.toString() ?? "");
    params.set("tab", id);
    router.replace(`/settings?${params.toString()}`, { scroll: false });
    onPick?.(id);
  }

  return (
    <aside className="bg-surface border-2 border-ink shadow-brut-sm p-3 self-start">
      <div className="lbl mb-2">Settings</div>
      <nav className="flex flex-col">
        {SETTINGS_TABS.map((t) => {
          const active = t.id === activeId;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              aria-current={active ? "page" : undefined}
              data-tab={t.id}
              className={cn(
                "text-left px-3 py-2 text-sm border-l-4 border-l-transparent transition-colors",
                "hover:bg-surface-2",
                active && "border-l-accent font-bold bg-surface-2",
              )}
            >
              {t.label}
            </button>
          );
        })}
      </nav>
    </aside>
  );
}
