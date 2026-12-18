// Types for the one use of Node's Buffer in the Worker (native base64; enabled by the nodejs_compat flag).
// Only the Worker typecheck reads this file; the Node build has @types/node.
declare module "node:buffer" {
  export const Buffer: {
    from(bytes: ArrayBufferLike, offset: number, length: number): { toString(encoding: "base64"): string };
  };
}
