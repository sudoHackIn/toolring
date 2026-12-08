import { prepareMcpServers, closeMcpServers } from "./mcp-servers.js";
import { configDirectory } from "./modules.js";
import { z } from "zod";
import { commandToolSchema, externalCommandList, type ToolSpec, moduleArgsSchema, moduleCallSchema, pipelineModuleAlias, prefixedName, type ToolringConfig } from "./config.js";
import { prepareConnections } from "./connections.js";
import { buildZodShape, parseInput } from "./schema.js";
import { parseToolTokens } from "./pipeline-io.js";
import { stageDecision, planExternalCommand } from "./pipeline.js";
import { preparePlanners } from "./command-plan.js";
import { createToolHandler, packageVersion, type CreateServerOptions } from "./server.js";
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

export { parseConfig } from "./config.js";

/** Invoke a configured tool from a script using the same argv and policy as the CLI. */
export async function callConfiguredTool(
  cfg: ToolringConfig, name: string, tokens: string[], opts: CreateServerOptions & { stream?: StreamConsumer; connection?: string } = {},
) {
  let spec: ToolSpec | undefined = cfg.tools.find(tool => prefixedName(cfg, tool) === name);
  const connections = await prepareConnections(cfg, opts);
  const directAlias = pipelineModuleAlias(name, cfg);
  const planners = await preparePlanners(cfg, opts, connections, !spec && !directAlias);
  const owned = planners.nativeCommands.has(name);
  const native = !spec && (owned || !directAlias && externalCommandList(cfg["bash-policy"])?.commands.includes(name));
  if (native) {
    const bash = cfg["bash-policy"];
    if (bash) {
      const verdict = stageDecision(bash, owned, name, tokens);
      if (verdict.action === "deny") throw new Error(`Command denied: ${verdict.reason}`);
      if (verdict.action === "confirm" && !opts.dryRun) throw new Error("Command requires user confirmation.");
    }
    spec = commandToolSchema.parse({ name: "cli_command", description: name, command: name, args: tokens });
    tokens = [];
  }
  if (!spec && !name.includes(".")) throw new Error(`Unknown tool "${name}". Run "toolring inspect <config.yaml>" to list the published names.`);

  if (spec && opts.connection !== undefined) throw new Error("--connection applies only to direct module calls.");
  const target = spec ?? moduleCallSchema.parse({ call: name, connection: opts.connection });
  const schema = spec ? z.object(buildZodShape(spec)).strict() : moduleArgsSchema;
  const normalized = spec ? parseToolTokens(spec, tokens, [], "cli").argv.map(token => token.replace(/^--/, "")) : tokens;
  const input = schema.safeParse(parseInput(spec, normalized));
  if (!input.success) {
    const issues = input.error.issues.map(issue => [issue.path.join("."), issue.message].filter(Boolean).join(": "));
    throw new Error(`Invalid arguments for "${name}": ${issues.join("; ")}`);
  }
  const preparedCommand = native && spec?.command ? planExternalCommand(cfg, planners.planCommand, name, spec.args) : undefined;
  const upstreams = prepareMcpServers(cfg, configDirectory(opts.configPath), packageVersion);
  try {
    const invoke = createToolHandler(cfg, target, {
      upstreams, registry: opts.registry, configPath: opts.configPath, dryRun: opts.dryRun, stream: opts.stream,
      env: opts.env ?? cfg.env, ...planners, preparedCommand,
    }, connections);
    return await invoke(input.data);
  } finally {
    await closeMcpServers(upstreams);
  }
}
