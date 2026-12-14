/** User-Agent for every outgoing request. */
export const UA = 'lichess.org-streamer-events/1.0';

/** Counts how often each string occurs. */
export function countBy(xs: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const x of xs) out[x] = (out[x] ?? 0) + 1;
  return out;
}

/** Runs `fn` over `items` with at most `limit` calls in flight. */
export async function mapConcurrent<T>(items: T[], limit: number, fn: (item: T, index: number) => Promise<void>) {
  let i = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (i < items.length) {
        const n = i++;
        await fn(items[n]!, n);
      }
    }),
  );
}
