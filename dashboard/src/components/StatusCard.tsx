"use client";

import * as React from "react";
import { TrendingUp, TrendingDown, Minus } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/primitives";
import { cn } from "@/lib/utils";

export interface StatusCardProps {
  title: string;
  value: string | number;
  icon: React.ReactNode;
  hint?: string;
  trend?: "up" | "down" | "flat";
  loading?: boolean;
}

export function StatusCard({
  title,
  value,
  icon,
  hint,
  trend,
  loading,
}: StatusCardProps) {
  const TrendIcon =
    trend === "up" ? TrendingUp : trend === "down" ? TrendingDown : Minus;
  const trendColor =
    trend === "up"
      ? "text-emerald-400"
      : trend === "down"
        ? "text-red-400"
        : "text-zinc-500";

  return (
    <Card className="relative overflow-hidden">
      <CardHeader>
        <CardTitle className="text-zinc-400 text-xs uppercase tracking-wider">
          {title}
        </CardTitle>
        <span className="text-zinc-500">{icon}</span>
      </CardHeader>
      <CardContent>
        <div className="flex items-end justify-between gap-2">
          <div
            className={cn(
              "text-3xl font-semibold tracking-tight text-zinc-100",
              loading && "shimmer rounded text-transparent",
            )}
          >
            {loading ? "—" : value}
          </div>
          {trend && !loading && (
            <TrendIcon className={cn("h-4 w-4 mb-1", trendColor)} />
          )}
        </div>
        <div className="mt-3 h-6 w-full rounded bg-gradient-to-r from-zinc-900/60 to-zinc-900/0 opacity-60" />
        {hint && (
          <div className="mt-2 text-xs text-zinc-500">{hint}</div>
        )}
      </CardContent>
    </Card>
  );
}
