import type { ToolOutputStream } from "./module-contract.js";

export type StreamConsumer = (chunks: AsyncIterable<Buffer>, stopSource: () => void) => Promise<void>;
export const pipelineOutputLimit = 256 * 1024;

export function isToolStream(value: unknown): value is ToolOutputStream {
  return typeof value === "object" && value !== null && Symbol.asyncIterator in value
    && typeof value[Symbol.asyncIterator] === "function";
}

export async function* outputBytes(source: ToolOutputStream, signal: AbortSignal) {
  signal.throwIfAborted();
  for await (const chunk of source) {
    signal.throwIfAborted();
    if (typeof chunk !== "string" && !(chunk instanceof Uint8Array)) {
      throw new TypeError("Tool streams must yield strings or Uint8Array chunks.");
    }
    // A producer can reuse its byte array as soon as the iterator advances.
    yield typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk);
  }
  signal.throwIfAborted();
}

export async function collectOutput(source: AsyncIterable<Buffer>) {
  const buffers: Buffer[] = [];
  let size = 0;
  for await (const chunk of source) {
    size += chunk.length;
    if (size > pipelineOutputLimit) throw new Error("Buffered tool output exceeds 256 KiB.");
    if (chunk.length) buffers.push(chunk);
  }
  return Buffer.concat(buffers, size);
}
