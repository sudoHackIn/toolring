import { z } from "zod";
import { moduleArgsSchema, moduleCallSchema, prefixedName, type ToolringConfig } from "./config.js";
import { prepareConnections } from "./connections.js";
import { buildZodShape, parseInput } from "./schema.js";
import { createToolHandler, type CreateServerOptions } from "./server.js";
import type { StreamConsumer } from "./tool-stream.js";

/** Wait for each stdout write before asking the handler for its next chunk. */
export const streamToStdout: StreamConsumer = async (chunks, stopSource) => {
  const stdout = process.stdout;
  let closed = false;
  let writeError: NodeJS.ErrnoException | undefined;
  const onClose = () => {
    closed = true;
    stopSource();
  };
  const onError = (error: NodeJS.ErrnoException) => {
    writeError = error;
    stopSource();
  };
  stdout.on("error", onError);
  stdout.on("close", onClose);
  try {
    for await (const chunk of chunks) {
      await new Promise<void>((resolve, reject) => stdout.write(chunk, error => {
        if (error) {
          onError(error);
          reject(error);
        } else resolve();
      }));
    }
  } catch (error) {
    // A consumer such as head can finish while the generator is still producing.
    if (writeError) {
      if (writeError.code !== "EPIPE" && writeError.code !== "ECONNRESET") throw writeError;
    } else if (!closed) throw error;
  } finally {
    stdout.off("error", onError);
    stdout.off("close", onClose);
  }
};

export async function callConfiguredTool(
  cfg: ToolringConfig, name: string, tokens: string[], opts: CreateServerOptions & { stream?: StreamConsumer; connection?: string },
) {
  const spec = cfg.tools.find(tool => prefixedName(cfg, tool) === name);
  if (!spec && !name.includes(".")) throw new Error(`Unknown tool "${name}". Run "toolring inspect <config.yaml>" to list the published names.`);

  if (spec && opts.connection !== undefined) throw new Error("--connection applies only to direct module calls.");
  const target = spec ?? moduleCallSchema.parse({ call: name, connection: opts.connection });
  const schema = spec ? z.object(buildZodShape(spec)).strict() : moduleArgsSchema;
  const input = schema.safeParse(parseInput(spec, tokens));
  if (!input.success) {
    const issues = input.error.issues.map(issue => [issue.path.join("."), issue.message].filter(Boolean).join(": "));
    throw new Error(`Invalid arguments for "${name}": ${issues.join("; ")}`);
  }
  const connections = await prepareConnections(cfg, opts);
  const invoke = createToolHandler(cfg, target, opts, connections);
  return invoke(input.data);
}
