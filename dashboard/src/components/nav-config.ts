/**
 * Shared navigation registry for Sidebar (desktop) and TopBar (mobile
 * hamburger menu). BUG_AUDIT #063 / B#88 — having two separate route
 * lists meant the mobile menu kept drifting behind the desktop sidebar
 * whenever a new top-level page shipped. The single source of truth
 * fixes that.
 *
 * Order within each section is rendered exactly as written. Adding a
 * new top-level route requires only an entry here.
 */

export interface NavItem {
  href: string;
  label: string;
}

export interface NavSection {
  label: string;
  items: NavItem[];
}

export const NAV: NavSection[] = [
  {
    label: "workspace",
    items: [{ href: "/", label: "Home" }],
  },
  {
    label: "channels",
    items: [
      // /email tabs cover per-message triage (pending/sent/discarded).
      // /leads is the per-person CRM — companies grouped, contacts auto-updated by Qwen.
      { href: "/leads", label: "Leads" },
      { href: "/email", label: "Email" },
      { href: "/linkedin", label: "LinkedIn" },
      { href: "/x", label: "X" },
      { href: "/voice", label: "Voice" },
      { href: "/origami", label: "Origami" },
    ],
  },
  {
    label: "system",
    items: [
      { href: "/knowledge", label: "Knowledge" },
      { href: "/history", label: "History" },
      { href: "/settings", label: "Settings" },
      { href: "/drafts", label: "Drafts" },
    ],
  },
];

/** Flattened list of all nav items, in section order. */
export const NAV_ITEMS: NavItem[] = NAV.flatMap((s) => s.items);
