import { cn } from "@/lib/utils";

export type AvatarProps = {
  initials: string;
  className?: string;
};

export function Avatar({ initials, className }: AvatarProps) {
  return (
    <div
      className={cn(
        "w-10 h-10 bg-accent text-accent-fg flex items-center justify-center font-bold font-mono text-sm border-2 border-ink",
        className,
      )}
      aria-hidden="true"
    >
      {initials}
    </div>
  );
}
