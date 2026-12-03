# Streaming tool output

## Implement a toolring handler

Return an async iterable of strings or `Uint8Array` chunks from a named module operation or a default handler. Each string is encoded as UTF-8. Bytes pass through unchanged. Supply line endings when producing lines. This example tails a log endpoint supplied by the deployment.

```ts
import type { ToolContext, ToolOutputStream } from "@sudohackin/toolring-mcp/module";

export async function* logs(_: object, { signal }: ToolContext): ToolOutputStream {
  const response = await fetch(process.env.BUILD_LOG_URL!, { signal });
  if (!response.ok || !response.body) throw new Error(`Log source returned ${response.status}`);
  const reader = response.body.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    reader.releaseLock();
  }
}
```

Publish the operation as `jenkins_logs_tail` and allow the two stages in the profile. The agent calls `run_bash` with `{"script":"jenkins_logs_tail | grep ERROR"}`. The external process reads chunks during production. Its stdin applies backpressure. Returning signals EOF. Throwing fails the pipeline, and a closed reader or cancelled call aborts `signal`. Pass the signal to blocking I/O and release resources in `finally`.

The runner prechecks every stage before streaming starts and checks dynamic arguments when they resolve. A live consumer may already have processed bytes if the producer later fails. `@stdin`, JSON tool arguments and `--field` need a complete value. These boundaries buffer up to 256 KiB. An ordinary direct MCP tool call collects a stream into a UTF-8 text result with the same buffer limit and usual display truncation. A Bash group has a 30-second timeout and a 256 KiB combined stdout/stderr limit. The agent receives the final `run_bash` result when the pipeline ends.

From a terminal, `toolring call jenkins_logs_tail | grep ERROR` streams handler bytes directly to the shell pipe. If the generator throws after yielding data, the reader keeps the bytes already written and `toolring call` reports the error on stderr with exit status 1. Enable Bash's `set -o pipefail` to propagate a producer failure through the pipeline.

## Implement stdout v1 over MCP

Independent servers and clients can use the following toolring extension on a direct `tools/call`. It uses MCP notifications and namespaced request/result metadata. [MCP message and metadata format](https://modelcontextprotocol.io/specification/2025-11-25/basic)

1. The server advertises `"experimental":{"io.github.config2mcp/stdout":{"version":1}}` in its initialization capabilities.
2. The client registers its notification handler before sending the request. To receive bytes, it includes the following metadata in **call params**, alongside `name` and `arguments`. Choose a distinct nonempty token for each in-flight call in the session.
3. For an iterable result, the server sends each frame in order, awaiting transport sends. Each frame carries the token, a zero-based consecutive sequence number and standard base64 for up to 49,152 bytes. Concatenate decoded bytes in order. Chunk boundaries may split lines or UTF-8 characters.
4. The final successful result carries the token and total frame count. An empty stream has zero frames. Check the sequence and count before accepting completion. An error, cancellation, disconnect or gap leaves a partial stream. Cancel using the ordinary MCP request ID.
5. Without v1 opt-in, return the usual tool result. With opt-in, a tool producing an ordinary value still returns its usual result. The terminal metadata identifies a streamed result. Each call chooses its own mode.

The following exchange uses an initialized connection. Each line is a JSON-RPC message.

```jsonl
{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"jenkins_logs_tail","arguments":{},"_meta":{"io.github.config2mcp/stdout":{"version":1,"token":"logs-7"}}}}
{"jsonrpc":"2.0","method":"notifications/io.github.config2mcp/stdout","params":{"token":"logs-7","seq":0,"data":"RVJST1IK"}}
{"jsonrpc":"2.0","id":7,"result":{"content":[],"_meta":{"io.github.config2mcp/stdout":{"version":1,"token":"logs-7","chunks":1}}}}
```

The example frame decodes to `ERROR\n`. The notification stream delivers bytes and has no per-frame acknowledgement. MCP progress reporting remains available separately. In a toolring pipeline, locally registered handlers supply their iterable directly to the runner.
