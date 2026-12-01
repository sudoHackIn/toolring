import type { OperationMetadata } from "../module-contract.js";

/** Pretty-print JSON supplied as text. */
export function format({ text }: Record<string, unknown>): string {
  if (typeof text !== "string") throw new TypeError('Expected a string parameter named "text".');
  return JSON.stringify(JSON.parse(text), null, 2);
}

export const operationMetadata = {
  format: {
    description: "Pretty-print a JSON document with two-space indentation.",
    params: [{ name: "text", required: true }],
    example: { text: '{"id":1}' },
  },
} satisfies OperationMetadata;
