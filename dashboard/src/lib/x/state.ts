type XLikeItem = object;

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function itemKey(item: XLikeItem): string {
  const record = item as Record<string, unknown>;
  const kind = text(record.kind) || "post";
  const body = text(record.body) || text(record.text);
  const target = text(record.replyToUrl) || text(record.recipient);
  return `${kind}\n${body}\n${target}`;
}

function itemTimeMs(item: XLikeItem): number {
  const record = item as Record<string, unknown>;
  const raw = text(record.sentAt) || text(record.createdAt);
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : 0;
}

function isFailedQueueItem(item: XLikeItem): boolean {
  const record = item as Record<string, unknown>;
  const status = text(record.status);
  return status === "error" || status === "denied";
}

export function reconcileXQueue<T extends XLikeItem>(
  queue: T[],
  sent: XLikeItem[],
): { queue: T[]; failed: T[]; superseded: T[] } {
  const sentByKey = new Map<string, number>();
  for (const item of sent) {
    if (text((item as Record<string, unknown>).status) !== "sent") continue;
    const key = itemKey(item);
    if (!key.trim()) continue;
    sentByKey.set(key, Math.max(sentByKey.get(key) ?? 0, itemTimeMs(item)));
  }

  const visible: T[] = [];
  const failed: T[] = [];
  const superseded: T[] = [];
  for (const item of queue) {
    const sentAt = sentByKey.get(itemKey(item));
    if (sentAt && sentAt >= itemTimeMs(item)) superseded.push(item);
    else if (isFailedQueueItem(item)) failed.push(item);
    else visible.push(item);
  }
  return { queue: visible, failed, superseded };
}
