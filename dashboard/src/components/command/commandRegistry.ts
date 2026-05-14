export type CommandGroup = "actions" | "pages" | "directives" | "knowledge";

export type Command = {
  id: string;
  group: CommandGroup;
  title: string;
  hint?: string;
  icon?: string;
  href?: string; // navigation route
  directive?: string; // sent to claw
  action?: () => void | Promise<void>;
};

export const ALL_COMMANDS: Command[] = [
  // Actions
  { id: "send-linkedin-dm", group: "actions", title: "Send LinkedIn DM…", icon: "↗", href: "/linkedin" },
  { id: "new-li-conn", group: "actions", title: "New LinkedIn connection request", icon: "+", hint: "⌘ L", href: "/linkedin" },
  { id: "resume-stale-li", group: "actions", title: "Resume stalled LinkedIn threads (5d+)", icon: "⏵", directive: "resume stale linkedin threads" },
  { id: "compose-email", group: "actions", title: "Compose email", icon: "✉", href: "/email" },
  { id: "new-x-thread", group: "actions", title: "New X thread", icon: "𝕏", href: "/x" },
  { id: "start-huddle", group: "actions", title: "Start Willow huddle", icon: "♪", href: "/voice" },

  // Pages
  { id: "go-home", group: "pages", title: "Home", icon: "📄", hint: "g h", href: "/" },
  { id: "go-history", group: "pages", title: "History", icon: "📄", hint: "g y", href: "/history" },
  // Legacy aliases for old route names — discoverable in palette search,
  // navigate to the canonical destination. No keyboard hints (those
  // belong to the canonical entries above) and no duplicate href with
  // /go-home (Sessions/Audit/Schedule deep-link to specific tabs).
  { id: "go-sessions", group: "pages", title: "Sessions", icon: "📄", href: "/history?tab=transcripts" },
  { id: "go-leads", group: "pages", title: "Leads", icon: "📄", href: "/leads" },
  { id: "go-audit", group: "pages", title: "Audit timeline", icon: "📄", href: "/history" },
  { id: "go-schedule", group: "pages", title: "Schedule viewer", icon: "📄", href: "/history?tab=schedule" },
  { id: "go-email", group: "pages", title: "Email", icon: "📄", hint: "g e", href: "/email" },
  { id: "go-linkedin", group: "pages", title: "LinkedIn", icon: "📄", hint: "g l", href: "/linkedin" },
  { id: "go-x", group: "pages", title: "X", icon: "📄", hint: "g x", href: "/x" },
  { id: "go-voice", group: "pages", title: "Voice", icon: "📄", hint: "g v", href: "/voice" },
  { id: "go-knowledge", group: "pages", title: "Knowledge", icon: "📄", hint: "g k", href: "/knowledge" },
  { id: "go-settings", group: "pages", title: "Settings", icon: "📄", hint: "g ,", href: "/settings" },

  // Directives (free-form to claw)
  { id: "directive-followups", group: "directives", title: "draft 2 follow-ups for stale linkedin threads >5d", icon: "▸", directive: "draft 2 follow-ups for stale linkedin threads >5 days" },

  // Knowledge
  { id: "find-fact", group: "knowledge", title: "Find fact in memory…", icon: "◆", href: "/knowledge" },
  { id: "sweep-stale", group: "knowledge", title: "Sweep stale facts (>30d)", icon: "↓", directive: "sweep stale memory entries older than 30 days" },
];

function score(title: string, q: string): number {
  if (title.startsWith(q)) return 100;
  if (title.includes(q)) return 50;
  let i = 0;
  for (const ch of title) {
    if (ch === q[i]) i++;
    if (i === q.length) return 25;
  }
  return 0;
}

export function matchCommands(query: string, pool: Command[] = ALL_COMMANDS): Command[] {
  const q = query.trim().toLowerCase();
  if (!q) return pool;
  return pool
    .map((c) => ({ c, s: score(c.title.toLowerCase(), q) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.c);
}

export const GROUP_LABELS: Record<CommandGroup, string> = {
  actions: "Quick actions",
  pages: "Pages",
  directives: "Directives",
  knowledge: "Knowledge",
};

export const GROUP_ORDER: CommandGroup[] = ["actions", "pages", "directives", "knowledge"];
