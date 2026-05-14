// Concurrency limiter: pLimit(n) returns a wrapper that caps in-flight
// thunks at n. FIFO queue. No external deps.

export interface Limiter {
  <T>(fn: () => Promise<T> | T): Promise<T>;
  readonly activeCount: number;
  readonly pendingCount: number;
}

export function pLimit(n: number): Limiter {
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`pLimit: n must be a positive integer, got ${n}`);
  }

  const queue: Array<() => void> = [];
  let active = 0;

  const next = () => {
    if (active >= n) return;
    const task = queue.shift();
    if (!task) return;
    active++;
    task();
  };

  const limit = (<T,>(fn: () => Promise<T> | T): Promise<T> => {
    return new Promise<T>((resolve, reject) => {
      const run = async () => {
        try {
          const result = await fn();
          resolve(result);
        } catch (err) {
          reject(err);
        } finally {
          active--;
          next();
        }
      };
      queue.push(run);
      next();
    });
  }) as Limiter;

  Object.defineProperty(limit, "activeCount", { get: () => active });
  Object.defineProperty(limit, "pendingCount", { get: () => queue.length });

  return limit;
}
