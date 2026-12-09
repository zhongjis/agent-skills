import { setTimeout } from 'node:timers/promises';
import { onTestFinished } from 'bun:test';

type PollOptions = { readonly timeout?: number; readonly interval?: number };
type Cleanup = () => void | Promise<void>;

export type Context = {
  readonly after: (fn: Cleanup) => void;
  readonly signal: AbortSignal;
  readonly waitFor: <T>(fn: () => T, options?: PollOptions) => Promise<Awaited<T>>;
};

export function testContext(): Context {
  const controller = new AbortController();
  onTestFinished(() => controller.abort());
  return {
    after: (fn) => onTestFinished(fn),
    signal: controller.signal,
    async waitFor<T>(fn: () => T, { timeout = 1_000, interval = 50 }: PollOptions = {}): Promise<Awaited<T>> {
      const deadline = performance.now() + timeout;
      for (;;) {
        try {
          return await fn();
        } catch (error) {
          const remaining = deadline - performance.now();
          if (remaining <= 0) throw error;
          await setTimeout(Math.min(remaining, interval), undefined, { signal: controller.signal });
        }
      }
    },
  };
}
