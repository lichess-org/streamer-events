import { randomBytes } from 'node:crypto';

/** User-Agent for every outgoing request. */
export const UA = 'lichess.org-streamer-events/1.0';

/** Whole milliseconds since `started`, a performance.now() reading. */
export const ms = (started: number) => Math.round(performance.now() - started);

/** The configured signing secret, else the one saved in state, else a new random one. */
export function signingSecret(configured: string | undefined, saved: string | undefined): { secret: string; generated: boolean } {
  const secret = configured ?? saved;
  return secret ? { secret, generated: false } : { secret: randomBytes(24).toString('hex'), generated: true };
}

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
