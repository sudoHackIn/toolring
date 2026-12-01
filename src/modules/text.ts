import type { OperationMetadata } from "../module-contract.js";

/** Trim the ends and collapse whitespace to single spaces. */
export function normalizeWhitespace({ text }: Record<string, unknown>): string {
  if (typeof text !== "string") throw new TypeError('Expected a string parameter named "text".');
  return text.trim().replace(/\s+/gu, " ");
}

export const operationMetadata = {
  normalizeWhitespace: {
    description: "Trim leading and trailing whitespace and collapse whitespace runs to one space.",
    params: [{ name: "text", required: true }],
    example: { text: "  hello   world  " },
  },
} satisfies OperationMetadata;
