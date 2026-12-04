/**
 * toolring — MCP server construction.
 *
 * Wires configured commands and Node.js handlers into an MCP server.
 */
import { Console } from "node:console";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { McpServer, type RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { CallToolResult, ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { buildZodShape } from "./schema.js";
import { inspectCatalog } from "./catalog.js";
import { authorizeCalls, commandAction, confirmInvocation } from "./call-policy.js";
import { runPipeline } from "./pipeline.js";
import { preparePlanners, reviewTarget, type CommandPlan } from "./command-plan.js";
import { buildArgv, executeCommand } from "./executor.js";
import {
  builtinModules, configDirectory, fileModuleLoader, resolveModuleLoader, splitModuleCall,
  type ModuleLoader, type ModuleRegistry,
} from "./modules.js";
import {
  effectiveCallPolicy, bashToolName, callToolName, catalogToolName, managementToolNames, reloadToolName, prefixedName,
  moduleArgsSchema, moduleCallSchema, moduleCalls, parseConfig, validateModuleCall,
  type ToolringConfig, type CommandToolSpec, type ModuleCall, type ToolSpec,
} from "./config.js";
import { prepareConnections, validateConnectionToolCalls, type PreparedConnection } from "./connections.js";
import { sendStdout, stdoutToken } from "./stdout-protocol.js";
import { collectOutput, isToolStream, outputBytes, type StreamConsumer } from "./tool-stream.js";
import { stdoutExtension, type ConnectionContext, type ToolContext } from "./module-contract.js";

export { prefixedName } from "./config.js";

const require = createRequire(import.meta.url);
export const packageVersion: string = require("@sudohackin/toolring-mcp/package.json").version;

/** Render an execution result as the text block the agent will read. */
function renderResult(spec: CommandToolSpec, res: import("./executor.js").ExecResult, pipeOutput?: boolean): CallToolResult {
  const parts: string[] = [];
  const ok = res.ok;

  if (res.dryRun) {
    return {
      content: [{
        type: "text",
        text: `[DRY RUN] nothing was executed.\n\n$ ${spec.command} ${res.argv.map(a => JSON.stringify(a)).join(" ")}`,
      }],
      isError: false,
    };
  }

  if (ok) {
    if (spec.jsonOutput) {
      const parsed = tryParseJson(res.stdout);
      if (parsed !== undefined) {
        return {
          content: [
            { type: "text", text: truncate(res.stdout) || "(empty stdout)" },
          ],
          structuredContent: parsed as Record<string, unknown>,
          isError: false,
        };
      }
    }
    parts.push((pipeOutput ? res.stdout : truncate(res.stdout)) || "(no output)");
  } else {
    parts.push(`Command failed (exit code: ${res.exitCode ?? "killed"}).`);
  }
  if (!ok || spec.includeStderr) {
    if (res.stderr.trim()) parts.push("stderr:\n" + truncate(res.stderr));
  }
  if (!ok) {
    parts.push(`stdout:\n${truncate(res.stdout) || "(no output)"}`);
    parts.push(`argv: ${res.argv.map(a => JSON.stringify(a)).join(" ")}`);
  }

  return { content: [{ type: "text", text: parts.join("\n\n") }], isError: !ok };
}

interface NodeTarget {
  label: string;
  exportName: string;
  load: ModuleLoader;
  connection?: PreparedConnection;
}

function resolveNodeTarget(
  spec: ModuleCall | { handler: string },
  configDir: string,
  cfg: ToolringConfig,
  registry: ModuleRegistry,
  connections: ReadonlyMap<string, PreparedConnection>,
): NodeTarget {
  if ("handler" in spec) {
    const filename = path.resolve(configDir, spec.handler);
    return {
      label: `handler ${JSON.stringify(filename)}`,
      exportName: "default",
      load: fileModuleLoader(filename),
    };
  }

  const [alias, exportName] = splitModuleCall(spec.call);
  const connection = spec.connection === undefined ? undefined : connections.get(spec.connection);
  const binding = spec.connection === undefined ? "" : ` using connection ${JSON.stringify(spec.connection)}`;
  return {
    label: `module function ${JSON.stringify(spec.call)}${binding}`,
    exportName,
    load: connection?.module === alias
      ? async () => connection.exports
      : resolveModuleLoader(alias, configDir, cfg, registry),
    connection,
  };
}

type Operation = (
  args: Record<string, unknown>, context: ToolContext | ConnectionContext<unknown>,
) => unknown;

type ToolRequest = Pick<RequestHandlerExtra<ServerRequest, ServerNotification>, "_meta" | "signal" | "sendNotification" | "requestId">;

async function loadOperation(target: NodeTarget): Promise<Operation> {
  const module = await target.load();
  if (typeof module !== "object" || module === null) {
    throw new Error(`Expected exports from ${target.label}.`);
  }
  const handler = Object.hasOwn(module, target.exportName) ? module[target.exportName] : undefined;
  if (typeof handler !== "function") {
    if (target.exportName === "default") throw new Error("Expected a default export that is a function.");
    throw new Error(`Expected a function export named "${target.exportName}" in ${target.label}.`);
  }
  return handler as Operation;
}

async function runNodeTool(
  name: string,
  targets: NodeTarget[],
  args: Record<string, unknown>,
  sequence: boolean,
  opts: ExecutionOptions,
  request?: ToolRequest,
): Promise<CallToolResult> {
  if (opts.dryRun) {
    const text = sequence
      ? ["[DRY RUN] Would call these Node.js steps in order.",
        ...targets.map((target, index) => `${index + 1}. ${target.label}`)].join("\n")
      : `[DRY RUN] Would call Node.js ${targets[0].label}.`;
    return { content: [{ type: "text", text }] };
  }

  const progressToken = request?._meta?.progressToken;
  let lastProgress = -Infinity;
  let finished = false;
  const reportProgress: ToolContext["reportProgress"] = async ({ progress, total, message }) => {
    if (!request || progressToken === undefined || finished || request.signal.aborted) return;
    if (!Number.isFinite(progress) || (total !== undefined && !Number.isFinite(total))) {
      throw new TypeError("Progress and total must be finite numbers.");
    }
    if (message !== undefined && typeof message !== "string") {
      throw new TypeError("A progress message must be a string.");
    }
    if (progress <= lastProgress) throw new Error("Progress must increase throughout the tool call.");
    lastProgress = progress;
    await request.sendNotification({ method: "notifications/progress", params: { progressToken, progress, total, message } });
  };

  const controller = new AbortController();
  const cancel = () => controller.abort();
  if (request?.signal.aborted) cancel();
  else request?.signal.addEventListener("abort", cancel, { once: true });
  const context = { signal: controller.signal, reportProgress };
  let index = 0;
  try {
    // Resolve all exports before any step runs so an invalid later export does not cause partial execution.
    const operations: Operation[] = [];
    for (const target of targets) {
      index = operations.length;
      operations.push(await loadOperation(target));
    }
    let result: unknown;
    for (const [step, handler] of operations.entries()) {
      index = step;
      const { connection } = targets[step];
      const params = sequence ? structuredClone(args) : args;
      controller.signal.throwIfAborted();
      result = connection
        ? await handler(params, { ...context, connection: await connection.getClient() })
        : await handler(params, context);
      if (isToolStream(result)) {
        const chunks = outputBytes(result, context.signal);
        const last = step === operations.length - 1;
        if (last && opts.stream) {
          await opts.stream(chunks, cancel);
          return { content: [] };
        }
        const token = last && opts.pipeOutput === undefined ? stdoutToken(request?._meta) : undefined;
        if (token && opts.server && request) {
          return await sendStdout(opts.server, request.requestId, token, chunks, context.signal);
        }
        result = (await collectOutput(chunks)).toString("utf8");
      }
    }
    const text = typeof result === "string" ? result : JSON.stringify(result, null, 2);
    const output = text ?? "(no output)";
    return { content: [{ type: "text", text: opts.pipeOutput ? output : truncate(output) }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const step = sequence ? ` at step ${index + 1} (${targets[index].label})` : "";
    return {
      content: [{ type: "text", text: truncate(`Node.js handler for "${name}" failed${step}: ${message}`) }],
      isError: true,
    };
  } finally {
    finished = true;
    cancel();
    request?.signal.removeEventListener("abort", cancel);
  }
}

function tryParseJson(text: string): unknown {
  const t = text.trim();
  if (!t) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
}

function truncate(s: string, max = 64_000): string {
  return s.length > max ? s.slice(0, max) + "\n…[truncated by toolring]" : s;
}

export interface CreateServerOptions {
  /** Path to the YAML file, used to resolve relative handler paths. */
  configPath?: string;
  /** Modules made available independently of the YAML config. */
  registry?: ModuleRegistry;
  /** CLI registry location for agents working on the active profile. */
  registryPath?: string;
  /** Resolved env block from the config file. */
  env?: Record<string, string>;
  /** When true, tool calls describe what would execute. */
  dryRun?: boolean;
}

type PreparedOptions = CreateServerOptions & Awaited<ReturnType<typeof preparePlanners>>;

type ExecutionOptions = PreparedOptions & {
  server?: McpServer["server"];
  preparedCommand?: CommandPlan;
  operationReview?: string[];
  confirm?: (invocation: Record<string, unknown>) => Promise<void>;
  pipeOutput?: boolean;
  stream?: StreamConsumer;
};

function createNodeHandler(
  cfg: ToolringConfig, name: string, calls: readonly (ModuleCall | { handler: string })[], sequence: boolean,
  opts: ExecutionOptions, connections: ReadonlyMap<string, PreparedConnection>, toolValidators?: string[],
) {
  const configDir = configDirectory(opts.configPath);
  const registry = opts.registry ?? builtinModules;
  const targets = calls.map(call => resolveNodeTarget(call, configDir, cfg, registry, connections));
  const moduleTargets = calls.filter((call): call is ModuleCall => "call" in call);
  const policy = effectiveCallPolicy(cfg);
  const enforcePolicy = policy && (policy.scope === "all" || name === callToolName);
  return async (args: Record<string, unknown>, request?: ToolRequest): Promise<CallToolResult> => {
    if (moduleTargets.length) {
      try {
        const confirm = opts.confirm ?? (invocation => confirmInvocation(invocation, opts.server, request));
        const reasons = opts.operationReview ?? await opts.reviewOperations(moduleTargets, args, toolValidators);
        await authorizeCalls(enforcePolicy ? policy : undefined, moduleTargets, args, confirm, opts.dryRun, reasons);
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] };
      }
    }
    return runNodeTool(name, targets, args, sequence, opts, request);
  };
}

/** Bind one configured tool to the execution path shared by MCP and the CLI. */
export function createToolHandler(
  cfg: ToolringConfig,
  spec: ToolSpec | ModuleCall,
  opts: ExecutionOptions,
  connections: ReadonlyMap<string, PreparedConnection>,
): (args: Record<string, unknown>, request?: ToolRequest) => Promise<CallToolResult> {
  if (!("name" in spec)) {
    if (!cfg["allow-unpublished-tools"]) throw new Error("Direct module calls require allow-unpublished-tools: true.");
    validateModuleCall(spec, cfg, opts.registry ?? builtinModules, spec.call);
    return createNodeHandler(cfg, callToolName, [spec], false, opts, connections);
  }
  if (spec.command !== undefined) {
    return async (args, request) => {
      try {
        const confirm = opts.confirm ?? (invocation => confirmInvocation(invocation, opts.server, request));
        const input = spec["command-policy"] ? z.object(buildZodShape(spec)).strict().parse(args) : args;
        const argv = buildArgv(spec, input);
        const sourceAction = spec["command-policy"] ? commandAction(spec["command-policy"], input) : "allow";
        if (sourceAction === "deny") throw new Error(`Command policy denied "${spec.name}" with these arguments.`);
        const plan = opts.preparedCommand ?? opts.planCommand(spec.command, argv);
        const review = opts.operationReview ?? await reviewTarget(opts.reviewOperations, spec, input, plan);
        if ((review.length || sourceAction === "confirm" || plan.action === "confirm") && !opts.dryRun) {
          await confirm({ tool: prefixedName(cfg, spec), command: spec.command, argv, connection: plan.connection,
            target: plan.target, reasons: [...plan.reasons, ...review] });
        }
        if (plan.target.kind === "module") {
          const invoke = createToolHandler(cfg, plan.target.tool, { ...opts, operationReview: review, confirm: async () => {} }, connections);
          return await invoke(plan.target.args, request);
        }
        return renderResult(spec, await executeCommand(spec, plan.target.argv, opts), opts.pipeOutput);
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] };
      }
    };
  }
  const calls = spec.handler === undefined ? moduleCalls(spec) : [{ handler: spec.handler }];
  return createNodeHandler(cfg, prefixedName(cfg, spec), calls, spec.steps !== undefined, opts, connections,
    "validators" in spec ? spec.validators : undefined);
}

function prepareTools(
  cfg: ToolringConfig,
  opts: ExecutionOptions,
  connections: ReadonlyMap<string, PreparedConnection>,
) {
  if (cfg.tools.length === 0) {
    // Zero tools configured (e.g. bare `toolring` server mode with no
    // config found). Register a single meta tool so the server is fully
    // functional over MCP and tells the caller how to add real tools.
    return [{
      name: "toolring_help",
      description: "This toolring server has no tools configured yet. Call this to learn how to add tools.",
      inputSchema: undefined,
      handler: async (): Promise<CallToolResult> => ({
        content: [{
          type: "text",
          text:
            "toolring exposes CLI commands and Node.js handlers described in a YAML config.\n\n" +
            "Use toolring_catalog to discover module functions available for this profile.\n\n" +
            "To add tools:\n" +
            "  1. Write a config file (see https://github.com/sudoHackIn/toolring#config-reference)\n" +
            "  2. Restart with: toolring serve <config.yaml>\n" +
            "     or set TOOLRING_CONFIG=<path> and run bare \"toolring\"\n\n" +
            "For automatic discovery, save toolring.yaml in the working directory or an ancestor up to the Git root.",
        }],
        isError: false,
      }),
    }];
  }

  return cfg.tools.map(spec => {
    const name = prefixedName(cfg, spec);
    // The SDK uses an object with a prototype to store tools.
    if (Object.hasOwn(Object.prototype, name)) {
      throw new Error(`Tool name "${name}" is reserved by the MCP SDK.`);
    }
    const shape = buildZodShape(spec);
    return {
      name,
      description: spec.description,
      inputSchema: spec.command === undefined || spec["command-policy"] ? z.object(shape).strict() : shape,
      handler: createToolHandler(cfg, spec, opts, connections),
    };
  });
}

class ConfiguredServer extends McpServer {
  private tools: RegisteredTool[] = [];
  private updatingTools = false;

  constructor({ configPath, registryPath }: CreateServerOptions) {
    const guide = require.resolve("@sudohackin/toolring-mcp/AGENT-INSTRUCTIONS.ru.md");
    const instructions = [readFileSync(guide, "utf8").trimEnd()];
    if (configPath) instructions.push(`Активный YAML на сервере: ${JSON.stringify(configPath)}`);
    if (registryPath) instructions.push(`Файл --registry на сервере: ${JSON.stringify(path.resolve(registryPath))}`);
    super({ name: "toolring", version: packageVersion }, {
      capabilities: { tools: {}, experimental: { [stdoutExtension]: { version: 1 } } },
      instructions: instructions.join("\n\n"),
    });
  }

  setTools(cfg: ToolringConfig, opts: PreparedOptions, connections: ReadonlyMap<string, PreparedConnection>): void {
    const tools = prepareTools(cfg, { ...opts, server: this.server }, connections);
    const conflict = tools.find(tool => managementToolNames.has(tool.name));
    if (conflict) throw new Error(`Tool name "${conflict.name}" is reserved by toolring.`);
    // Apply the entire list synchronously. Calls already in progress retain their registered handlers.
    this.updatingTools = true;
    try {
      for (const tool of this.tools) tool.remove();
      this.tools = tools.map(({ name, description, inputSchema, handler }) =>
        this.registerTool(name, { description, inputSchema }, handler));
      if (cfg["allow-unpublished-tools"] === true) {
        this.tools.push(registerModuleCaller(this, cfg, opts, connections));
      }
      if (cfg["bash-policy"]) {
        this.tools.push(this.registerTool(bashToolName, {
          description: "Run a pipeline of permitted commands and tools. Use an unquoted @stdin argument to insert one line from the preceding stage. Pass tool arguments as --name VALUE or one quoted JSON object. Use --field /path to pipe one value, or repeated --field alias=/path to pipe a JSON object."
            + (cfg["allow-unpublished-tools"] ? " Use module.function from toolring_catalog to invoke a module directly. Its flags pass strings; use JSON for other types. Add --connection ALIAS for a bound call." : ""),
          inputSchema: z.object({
            script: z.string().min(1).max(64_000),
            dryRun: z.boolean().optional().describe("Preview stage policy decisions without executing commands or requesting approval."),
            vars: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(64_000))
              .optional().describe("Explicit string variables for pipeline arguments. Resolved before policy checks."),
          }).strict(),
        }, async ({ script, vars, dryRun }, request) => {
          try {
            return await runPipeline(cfg, script, {
              dryRun: opts.dryRun || dryRun, env: opts.env, signal: request.signal, vars, registry: opts.registry ?? builtinModules,
              confirm: plan => confirmInvocation(plan, this.server, request),
              planCommand: opts.planCommand, reviewOperations: opts.reviewOperations, nativeCommands: opts.nativeCommands,
              invoke: (target, args, confirm, pipeOutput, stream, preparedCommand, operationReview) => {
                const execution = { ...opts, server: this.server, confirm, pipeOutput, stream, preparedCommand, operationReview };
                const handler = createToolHandler(cfg, target, execution, connections);
                return handler(args, request);
              },
            });
          } catch (error) {
            return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] };
          }
        }));
      }
    } finally {
      this.updatingTools = false;
    }
  }

  override sendToolListChanged(): void {
    if (!this.updatingTools) super.sendToolListChanged();
  }
}

function registerModuleCaller(
  server: ConfiguredServer,
  cfg: ToolringConfig,
  opts: PreparedOptions,
  connections: ReadonlyMap<string, PreparedConnection>,
): RegisteredTool {
  return server.registerTool(callToolName, {
    description: "Invoke a named module function from toolring_catalog. Pass its arguments and, if needed, a connection alias from the catalog.",
    inputSchema: moduleCallSchema.extend({ args: moduleArgsSchema.default({}) }),
  }, async ({ args, ...call }, request): Promise<CallToolResult> => {
    try {
      const invoke = createToolHandler(cfg, call, { ...opts, server: server.server }, connections);
      return await invoke(args, request);
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] };
    }
  });
}

function registerManagementTools(
  server: ConfiguredServer,
  active: ToolringConfig,
  opts: PreparedOptions,
  connections: ReadonlyMap<string, PreparedConnection>,
): void {
  const { configPath } = opts;
  let latestReload = 0;
  server.registerTool(catalogToolName, {
    description: "List module aliases, or inspect its operations, descriptions, parameters, examples and use in the active profile.",
    inputSchema: z.object({ module: z.string().optional().describe("Exact alias from the module list") }).strict(),
  }, async ({ module }): Promise<CallToolResult> => {
    try {
      const catalog = await inspectCatalog(module, active, opts.registry ?? builtinModules, configPath, connections);
      return { content: [{ type: "text", text: JSON.stringify(catalog) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] };
    }
  });
  server.registerTool(reloadToolName, {
    description: "Reload the tools from this server's YAML file. Call after saving changes to the file.",
    inputSchema: z.object({}).strict(),
  }, async (): Promise<CallToolResult> => {
    const reload = ++latestReload;
    try {
      if (!configPath) throw new Error("This server started without a YAML config file.");
      const next = parseConfig(readFileSync(configPath, "utf8"), opts.registry);
      if (isDeepStrictEqual(next, active)) {
        return { content: [{ type: "text", text: "Configuration is already up to date." }] };
      }
      // Reuse live clients. The module contract has no hook for closing replaced clients.
      if (!isDeepStrictEqual(next.connections ?? {}, active.connections ?? {}) ||
          Object.values(active.connections ?? {}).some(({ module }) =>
            next.modules?.[module] !== active.modules?.[module])) {
        throw new Error("Changes to connections or their module paths require a server restart.");
      }
      await validateConnectionToolCalls(next, connections, opts);
      const planners = await preparePlanners(next, opts, connections);
      if (reload !== latestReload) throw new Error("A newer reload request superseded this one.");
      server.setTools(next, { ...opts, env: next.env, ...planners }, connections);
      active = next;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        content: [{ type: "text", text: `Could not reload configuration. Previous tools are still active. ${message}` }],
        isError: true,
      };
    }

    void server.server.sendToolListChanged().catch(error => {
      console.error("toolring: could not notify client of reloaded tools:", error);
    });
    return { content: [{ type: "text", text: `Reloaded configuration (${active.tools.length} configured tools).` }] };
  });
}

/** Build an McpServer from a validated config. */
export async function createServer(cfg: ToolringConfig, opts: CreateServerOptions = {}): Promise<McpServer> {
  if (opts.configPath) opts = { ...opts, configPath: path.resolve(opts.configPath) };
  const connections = await prepareConnections(cfg, opts);
  const prepared = { ...opts, ...await preparePlanners(cfg, opts, connections) };
  const server = new ConfiguredServer(opts);
  server.setTools(cfg, prepared, connections);
  registerManagementTools(server, cfg, prepared, connections);
  return server;
}

/** Connect the MCP server to stdio. */
export async function runStdio(cfg: ToolringConfig, opts: CreateServerOptions = {}): Promise<void> {
  // A reload can add Node.js tools even if the initial configuration has only commands.
  globalThis.console = new Console(process.stderr);
  const server = await createServer(cfg, opts);
  await server.connect(new StdioServerTransport());
}
