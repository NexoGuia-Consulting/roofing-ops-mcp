// Types for the one Node API the Worker uses (enabled by the nodejs_compat flag).
// Only the Worker typecheck reads this file; the Node build has @types/node.
declare module "node:async_hooks" {
  export class AsyncLocalStorage<T> {
    run<R>(store: T, callback: () => R): R;
    getStore(): T | undefined;
  }
}
