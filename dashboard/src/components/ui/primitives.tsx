"use client";
import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

export function Card({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        "border-2 border-ink bg-surface shadow-brut",
        className,
      )}
      {...props}
    />
  );
}

export function CardHeader({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        "px-4 py-3 flex items-center justify-between border-b-2 border-ink",
        className,
      )}
      {...props}
    />
  );
}

export function CardTitle({
  className,
  ...props
}: React.HTMLAttributes<HTMLHeadingElement>) {
  return (
    <h3
      className={cn(
        "font-mono text-xs font-bold uppercase tracking-wider text-ink",
        className,
      )}
      {...props}
    />
  );
}

export function CardContent({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("p-4", className)} {...props} />;
}

const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 border-2 border-ink font-mono text-xs font-bold uppercase tracking-wider transition-[transform,box-shadow] duration-75 brut-press disabled:opacity-50 disabled:pointer-events-none",
  {
    variants: {
      variant: {
        primary: "bg-accent text-accent-fg shadow-brut",
        default: "bg-surface text-ink shadow-brut-sm",
        ghost: "bg-surface text-ink border-transparent",
        danger: "bg-err text-white shadow-brut",
      },
      size: {
        sm: "h-8 px-3",
        md: "h-10 px-4",
        lg: "h-12 px-6 text-sm",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "md",
    },
  },
);

type ButtonVariant = NonNullable<VariantProps<typeof buttonVariants>["variant"]>;

export type ButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
  size?: VariantProps<typeof buttonVariants>["size"];
};

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  function Button({ className, variant, size, type = "button", ...props }, ref) {
    return (
      <button
        ref={ref}
        type={type}
        className={cn(buttonVariants({ variant, size }), className)}
        {...props}
      />
    );
  },
);

const fieldBase =
  "w-full bg-surface border-2 border-ink px-3.5 py-2.5 text-sm text-ink placeholder:text-ink-mute outline-none focus:shadow-brut-acc transition-shadow";

export const Input = React.forwardRef<
  HTMLInputElement,
  React.InputHTMLAttributes<HTMLInputElement>
>(function Input({ className, ...props }, ref) {
  return (
    <input
      ref={ref}
      className={cn(fieldBase, className)}
      {...props}
    />
  );
});

export const Textarea = React.forwardRef<
  HTMLTextAreaElement,
  React.TextareaHTMLAttributes<HTMLTextAreaElement>
>(function Textarea({ className, ...props }, ref) {
  return (
    <textarea
      ref={ref}
      className={cn(fieldBase, "min-h-[80px]", className)}
      {...props}
    />
  );
});

export function Separator({ className }: { className?: string }) {
  return <div className={cn("h-px bg-border-soft w-full", className)} />;
}

export function ScrollArea({
  className,
  tabIndex,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      tabIndex={tabIndex ?? 0}
      className={cn(
        "overflow-y-auto scrollbar-brut",
        className,
      )}
      {...props}
    />
  );
}

export function StatusDot({
  status,
}: {
  status: "ok" | "warn" | "error" | "unknown";
}) {
  const colors = {
    ok: "bg-ok",
    warn: "bg-warn",
    error: "bg-err",
    unknown: "bg-ink-mute",
  } as const;
  return (
    <span
      className={cn(
        "inline-block h-2 w-2 border border-ink",
        colors[status],
      )}
    />
  );
}
