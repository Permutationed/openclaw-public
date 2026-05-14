import Link from "next/link";
import { cn } from "@/lib/utils";

export type HomeAction = {
  category: string;
  title: string;
  description: string;
  href?: string;
  featured?: boolean;
};

export type ActionsGridProps = {
  actions: HomeAction[];
};

export function ActionsGrid({ actions }: ActionsGridProps) {
  return (
    <div className="grid grid-cols-2 lg:grid-cols-4 gap-3.5 px-7 pb-6">
      {actions.map((a) => {
        const body = (
          <div
            className={cn(
              "border-2 border-ink shadow-brut p-4 brut-press cursor-pointer h-full flex flex-col",
              a.featured
                ? "bg-accent text-accent-fg"
                : "bg-surface text-ink",
            )}
          >
            <div
              className={cn(
                "font-mono text-[11px] font-bold uppercase tracking-[0.1em]",
                a.featured ? "text-accent-fg/85" : "text-ink-mute",
              )}
            >
              {a.category}
            </div>
            <div
              className={cn(
                "text-base font-bold mt-2 leading-snug",
                a.featured ? "text-accent-fg" : "text-ink",
              )}
            >
              {a.title}
            </div>
            <div
              className={cn(
                "text-xs mt-1",
                a.featured ? "text-accent-fg/85" : "text-ink-soft",
              )}
            >
              {a.description}
            </div>
          </div>
        );
        return a.href ? (
          <Link key={a.title} href={a.href} className="block">
            {body}
          </Link>
        ) : (
          <div key={a.title}>{body}</div>
        );
      })}
    </div>
  );
}
