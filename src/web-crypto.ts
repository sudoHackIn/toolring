import { webcrypto } from "node:crypto";

/** The HTTP transport in the MCP SDK expects Web Crypto on globalThis, including on Node 18. */
export function ensureWebCrypto(): void {
  if (typeof globalThis.crypto === "undefined") {
    Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true });
  }
}
