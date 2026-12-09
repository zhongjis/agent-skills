import { setTimeout } from 'node:timers/promises';
import { afterAll, onTestFinished } from 'bun:test';

type PollOptions = { readonly timeout?: number; readonly interval?: number };
type Cleanup = () => void | Promise<void>;

export type Context = {
  readonly after: (fn: Cleanup) => void;
  readonly signal: AbortSignal;
  readonly waitFor: <T>(fn: () => T, options?: PollOptions) => Promise<Awaited<T>>;
};

const deferred: Cleanup[] = [];
afterAll(async () => {
  for (const fn of deferred.splice(0).reverse()) await fn();
});

function registerCleanup(fn: Cleanup): void {
  try {
    onTestFinished(fn);
  } catch {
    deferred.push(fn);
  }
}

export function testContext(): Context {
  const controller = new AbortController();
  registerCleanup(() => controller.abort());
  return {
    after: registerCleanup,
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
