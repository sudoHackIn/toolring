import path from "node:path";
import { evaluateWhen, parseWhenArgs } from "./bash-when.js";
import { argumentMismatch, commandMismatch, guardMismatch, type ArgumentPattern } from "./argv-policy.js";
import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  effectiveCallPolicy, externalCommandList, bashToolName, commandNamePattern, pipelineModuleAlias, managementToolNames, moduleArgsSchema, moduleCalls, moduleCallSchema,
  prefixedName, validateModuleCall, type ToolringConfig, type ModuleCall, type ToolSpec,
} from "./config.js";
import { moduleAvailabilityError, type ModuleRegistry } from "./modules.js";
import { commandAction, moduleAction, selectAction, type Action } from "./call-policy.js";
import { buildZodShape, parseInput } from "./schema.js";
import { parsePipeline, stdinMarker, type PipelineStage, type WordPart } from "./pipeline-parser.js";
import { collectOutput, pipelineOutputLimit, type StreamConsumer } from "./tool-stream.js";
import { PipelineExitError, runBashProcesses, runShellCd } from "./bash-process.js";
import { reviewTarget, type CommandPlan, type CommandPlanner, type ReviewOperations } from "./command-plan.js";
import { buildArgv } from "./executor.js";
import { parseToolTokens, pipeToolOutput } from "./pipeline-io.js";

type ToolTarget = ToolSpec | ModuleCall;
const connectionOption = "--connection=";

interface ToolStage {
  target: ToolTarget;
  args: Record<string, unknown>;
  input: "none" | "line" | "json" | "argv";
  param?: string;
  policy: Action;
}

function toolAction(cfg: ToolringConfig, spec: ToolTarget, args: Record<string, unknown>, pending?: ReadonlySet<string> | null) {
  const policy = effectiveCallPolicy(cfg);
  if (!("params" in spec)) return policy ? moduleAction(policy, spec, args, pending) : "allow";
  const actions: { action: Action }[] = [];
  if (spec.command !== undefined && spec["command-policy"]) {
    actions.push({ action: commandAction(spec["command-policy"], args, pending ?? undefined) });
  }
  if (policy?.scope === "all") {
    for (const call of moduleCalls(spec)) actions.push({ action: moduleAction(policy, call, args, pending) });
  }
  return selectAction(actions, "allow");
}

function toolTarget(spec: ToolTarget, args?: Record<string, unknown>) {
  if (!("params" in spec)) return spec;
  if (spec.command === undefined) return spec.handler ?? moduleCalls(spec);
  return { command: spec.command, argv: args && buildArgv(spec, args) };
}

function parseToolArgs(spec: ToolTarget, argv: string[], pending = new Set<string>()) {
  if (!("params" in spec)) {
    if (argv[0]?.trimStart().startsWith("{")) return moduleArgsSchema.parse(parseJsonArgs(argv[0]));
    const args: Record<string, string> = Object.create(null);
    for (const token of argv) {
      const equals = token.indexOf("=");
      const key = token.slice(2, equals);
      if (Object.hasOwn(args, key)) throw new Error(`Parameter "${key}" was supplied twice.`);
      args[key] = token.slice(equals + 1);
    }
    return moduleArgsSchema.parse(args);
  }
  const shape = buildZodShape(spec);
  for (const name of pending) delete shape[name];
  const tokens = argv.map(token => token.startsWith("--") ? token.slice(2) : token);
  return z.object(shape).strict().parse(parseInput(spec, tokens));
}

function prepareTool(cfg: ToolringConfig, spec: ToolTarget, stage: PipelineStage, piped: boolean, dynamicArgs: number[]): ToolStage {
  const bindings = cfg["bash-policy"]?.stdin;
  const param = bindings && Object.hasOwn(bindings, stage.command) ? bindings[stage.command] : undefined;
  const input = !piped ? "none" : stage.stdinArgs?.length ? "argv" : param ? "line" : "json";
  const pending = new Set<string>();
  if (input === "line") pending.add(param!);
  if (input === "json" && "params" in spec) for (const p of spec.params) pending.add(p.name);
  let staticArgv = stage.argv;
  if (dynamicArgs.length) {
    for (const index of dynamicArgs) {
      const option = stage.argv[index].split("=", 1)[0];
      if (pending.has(option.slice(2)) || stage.argv.some((arg, i) => i !== index && arg.startsWith(option + "="))) {
        throw new Error(`Parameter "${option.slice(2)}" was supplied twice.`);
      }
      pending.add(option.slice(2));
    }
    staticArgv = stage.argv.filter((_, i) => !dynamicArgs.includes(i));
  }
  if (!("params" in spec)) staticArgv = staticArgv.filter(arg => !arg.startsWith(connectionOption));
  if (input === "json" && (staticArgv.length || dynamicArgs.length)) throw new Error("Use --name @stdin to pass a piped value alongside tool flags, or pipe one JSON argument object.");
  const args = parseToolArgs(spec, staticArgv, pending);
  const policy = toolAction(cfg, spec, args, input === "json" && !("params" in spec) ? null : pending);
  return { target: spec, args, param, input, policy };
}

function readLine(data: Buffer) {
  const line = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data).replace(/\r?\n$/, "");
  if (!line || /[\r\n\0]/.test(line)) throw new Error("Expected one nonempty line without NUL for the piped argument.");
  return line;
}

function parseJsonArgs(text: string): unknown {
  try { return JSON.parse(text); }
  catch { throw new Error("Expected one JSON argument object."); }
}

function toolArgs(stage: ToolStage, data: Buffer, argv: string[], dynamic: boolean) {
  const { target } = stage;
  const tokens = "params" in target ? argv : argv.filter(arg => !arg.startsWith(connectionOption));
  const args = dynamic ? parseToolArgs(target, tokens, stage.input === "line" ? new Set([stage.param!]) : undefined) : stage.args;
  if (stage.input === "none" || stage.input === "argv") return args;
  const value = stage.input === "line"
    ? { ...args, [stage.param!]: readLine(data) }
    : parseJsonArgs(data.toString("utf8"));
  return "params" in target ? z.object(buildZodShape(target)).strict().parse(value) : moduleArgsSchema.parse(value);
}

interface PipelineOptions {
  nativeCommands: ReadonlyMap<string, unknown>;
  planCommand: CommandPlanner;
  reviewOperations: ReviewOperations;
  registry: ModuleRegistry;
  signal: AbortSignal;
  vars?: Record<string, string>;
  dryRun?: boolean;
  stopOnError?: boolean;
  env?: Record<string, string>;
  confirm: (plan: Record<string, unknown>) => Promise<void>;
  invoke: (target: ToolTarget, args: Record<string, unknown>, confirm: PipelineOptions["confirm"], pipeOutput: boolean, stream?: StreamConsumer, preparedCommand?: CommandPlan, operationReview?: string[]) => Promise<CallToolResult>;
}

interface ArgumentBinding {
  index: number;
  parts?: WordPart[]; // absent for @stdin
}

interface PipelineScope {
  cwd: string;
  pwd: string;
  previousCwd?: string;
  variables: Map<string, string>;
}

function childScope(scope: PipelineScope): PipelineScope {
  return { ...scope, variables: new Map(scope.variables) };
}

function substitutionValue(output: Buffer) {
  let end = output.length;
  while (end && output[end - 1] === 10) end--;
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(output.subarray(0, end));
}

async function bindArguments(argv: string[], bindings: ArgumentBinding[], data: Buffer, scope: PipelineScope, assignment: boolean,
  capture: (stages: PipelineStage[]) => Promise<Buffer>) {
  if (!bindings.length) return argv;
  const resolved = [...argv];
  let bytes = argv.reduce((sum, arg) => sum + Buffer.byteLength(arg), 0) - bindings.length * stdinMarker.length;
  function checkSize(piece: string) {
    bytes += Buffer.byteLength(piece);
    if (bytes > pipelineOutputLimit) throw new Error("Resolved pipeline arguments exceed 256 KiB.");
    return piece;
  }
  let line: string | undefined;
  for (const { index, parts } of bindings) {
    let value = "";
    if (parts) {
      for (const part of parts) {
        if (typeof part === "string") {
          value += checkSize(part);
          continue;
        }
        const text = "variable" in part ? scope.variables.get(part.variable) : substitutionValue(await capture(part.stages));
        if (text === undefined) throw new Error(`Undefined pipeline variable "${part.source}".`);
        if (text.includes("\0")) throw new Error("NUL is invalid in an argument.");
        if (!assignment && !part.quoted && (!text || /[\s*?\[]/.test(text))) {
          throw new Error(`Double-quote ${part.source} to pass its value as a single argument.`);
        }
        value += checkSize(text);
      }
    } else {
      line ??= readLine(data);
      value = checkSize(line);
    }
    resolved[index] = argv[index].slice(0, -stdinMarker.length) + value;
  }
  return resolved;
}

function argvMismatch(patterns: ArgumentPattern[], argv: string[], pending: ReadonlySet<number>, substitutions: ReadonlySet<number>): string | undefined {
  if (patterns.length !== argv.length) return `expected ${patterns.length} arguments, got ${argv.length}`;
  let knownLine: string | undefined;
  for (const i of pending) {
    const expected = patterns[i];
    if (typeof expected !== "string") continue;
    const prefix = argv[i].slice(0, -stdinMarker.length);
    if (substitutions.has(i)) {
      if (!expected.startsWith(prefix)) return "substitution cannot satisfy the argument pattern";
      continue;
    }
    const candidate = expected.slice(prefix.length);
    if (!expected.startsWith(prefix) || !candidate || /[\r\n\0]/.test(candidate)
      || (knownLine !== undefined && candidate !== knownLine)) return "stdin cannot satisfy the argument pattern";
    knownLine = candidate;
  }
  for (const [i, pattern] of patterns.entries()) {
    if (substitutions.has(i) || (pending.has(i) && knownLine === undefined)) continue;
    const value = pending.has(i) ? argv[i].slice(0, -stdinMarker.length) + knownLine : argv[i];
    const reason = argumentMismatch(pattern, value);
    if (reason) return `argument ${i + 1}: ${reason}`;
  }
}

export function bashDecision(policy: NonNullable<ToolringConfig["bash-policy"]>, command: string, argv: string[], slots: number[] = [], substitutions = new Set<number>()) {
  const pending = new Set(slots);
  const commonOptions = [];
  for (const [index, guard] of (policy.guards ?? []).entries()) {
    if (guard.command !== command) continue;
    if (!guard.subcommand) commonOptions.push(guard.require);
    const issue = guardMismatch(guard, argv, pending);
    if (issue) return { action: "deny" as const, source: "guard", reason: `bash-policy guard ${index + 1}: ${issue}` };
  }
  const conditions = policy.rules.flatMap(rule => rule.command === command && rule.when ? [rule.when] : []);
  let whenArgs: ReturnType<typeof parseWhenArgs> | undefined;
  try {
    if (conditions.length) whenArgs = parseWhenArgs(conditions, argv, pending);
  } catch (error) {
    return { action: "deny" as const, source: "when", reason: String(error) };
  }
  const matches: { action: Action; number: number; reason?: string }[] = [];
  const reasons: string[] = [];
  for (const [index, rule] of policy.rules.entries()) {
    if (rule.command !== command) continue;
    if (rule.when && whenArgs) {
      let result;
      try {
        result = evaluateWhen(rule.when, whenArgs);
      } catch (error) {
        return { action: "deny" as const, source: "when", reason: `rule ${index + 1}: ${error}` };
      }
      const reason = `when ${JSON.stringify(rule.when)}: ${result}`;
      if (result === true || (result === "pending" && rule.action !== "deny")) {
        matches.push({ number: index + 1, action: rule.action, reason });
      } else if (reasons.length < 3) reasons.push(`rule ${index + 1}: ${reason}`);
      continue;
    }
    if (slots.length && rule.action === "deny" && (rule.argv || rule.match)) continue;
    const issue = rule.match ? commandMismatch(rule.match, argv, pending, commonOptions)
      : rule.argv ? argvMismatch(rule.argv, argv, pending, substitutions) : undefined;
    if (!issue) matches.push({ action: rule.action, number: index + 1 });
    else if (reasons.length < 3) reasons.push(`rule ${index + 1}: ${issue}`);
  }
  const defaults = policy["command-defaults"];
  const overridden = defaults !== undefined && Object.hasOwn(defaults, command);
  const fallback = overridden ? defaults[command] : policy.default;
  const action = selectAction(matches, fallback);
  const winner = matches.find(rule => rule.action === action);
  if (winner) return { action, source: "rule", reason: [`bash-policy rule ${winner.number} (${action})`, winner.reason].filter(Boolean).join("; ") };
  const key = overridden ? `command-defaults.${command}` : "default";
  return { action, source: overridden ? "command-default" : "default",
    reason: [`bash-policy.${key} = ${fallback}`, ...reasons].join("; ") };
}

export function stageDecision(policy: NonNullable<ToolringConfig["bash-policy"]>, managed: boolean,
  command: string, argv: string[], slots: number[] = [], substitutions = new Set<number>()) {
  const allowed = externalCommandList(policy);
  if (!allowed) return bashDecision(policy, command, argv, slots, substitutions);
  if (managed) return { action: "allow" as const, source: "tool", reason: "Resolved by Toolring" };
  const permitted = allowed.commands.includes(command);
  return { action: permitted ? "allow" as const : "deny" as const, source: allowed.source,
    reason: `External command "${command}" is ${permitted ? "allowed" : "not allowed"} by name` };
}

/** Raw shell stages retain their bash policy when an adapter rewrites the process arguments. */
export function planExternalCommand(cfg: ToolringConfig, planner: CommandPlanner, command: string, argv: string[]) {
  const plan = planner(command, argv);
  const policy = cfg["bash-policy"];
  if (!policy || plan.target.kind !== "process") return plan;
  const effective = plan.target.argv;
  if (argv.length === effective.length && argv.every((arg, i) => arg === effective[i])) return plan;
  const decision = bashDecision(policy, command, effective);
  if (decision.action === "deny") throw new Error(`Bash policy denied transformed argv: ${decision.reason}`);
  if (decision.action === "confirm") return { ...plan, action: decision.action, reasons: [...plan.reasons, decision.reason] };
  return plan;
}

function planStageCommand(cfg: ToolringConfig, planner: CommandPlanner, command: string, argv: string[], tool?: ToolStage, args = tool?.args) {
  if (!tool) return planExternalCommand(cfg, planner, command, argv);
  const target = tool.target;
  if ("command" in target && target.command !== undefined) return planner(target.command, buildArgv(target, args ?? tool.args));
}

function processStage(stage: PipelineStage & { preparedCommand?: CommandPlan }) {
  const target = stage.preparedCommand?.target;
  return { command: stage.command, argv: target?.kind === "process" ? target.argv : stage.argv };
}

export async function runPipeline(cfg: ToolringConfig, script: string, opts: PipelineOptions): Promise<CallToolResult> {
  if (!cfg["bash-policy"]) throw new Error("run_bash is disabled.");
  const policy = cfg["bash-policy"];
  const tools = new Map(cfg.tools.map(spec => [prefixedName(cfg, spec), spec]));
  const prepareStage = async (stage: PipelineStage, index: number, location: string, directoryMayChange: boolean) => {
    const { command, argv } = stage;
    if (managementToolNames.has(command) || command === bashToolName || command === "toolring_help" && !tools.has(command)) {
      throw new Error(`Management tool "${command}" cannot be a pipeline stage.`);
    }
    const owned = opts.nativeCommands.has(command);
    const alias = owned ? undefined : pipelineModuleAlias(command, cfg);
    const problem = alias && moduleAvailabilityError(alias, cfg, opts.registry);
    if (problem) throw new Error(`Stage "${command}": ${problem}.`);
    if (alias && !cfg["allow-unpublished-tools"]) throw new Error("Direct module calls require allow-unpublished-tools: true.");
    const spec = tools.get(command) ?? (alias ? { name: command } : undefined);
    if (!stage.assignment && !spec && !commandNamePattern.test(command)) throw new Error(`Expected a bare command name at stage ${index + 1}.`);
    const slots = [...(stage.stdinArgs ?? []), ...(stage.substitutions?.keys() ?? [])].sort((a, b) => a - b);
    const invocation = spec ? parseToolTokens(spec, argv, slots) : { argv, fields: [], stdinArgs: slots };
    if (invocation.stdinArgs.length !== slots.length) throw new Error("Dynamic tool arguments require a named parameter.");
    const bindings = slots.map((rawIndex, n) => ({ index: invocation.stdinArgs[n], parts: stage.substitutions?.get(rawIndex) }));
    const stdinArgs = bindings.filter(binding => !binding.parts).map(binding => binding.index);
    const substitutions = new Set(bindings.filter(binding => binding.parts).map(binding => binding.index));
    const managed = owned || !!spec;
    const builtin = stage.assignment ? "assignment" : command === "cd" && !managed ? "cd" : undefined;
    const decision = stage.assignment
      ? { action: "allow" as const, source: "assignment", reason: "Assign a request-local variable" }
      : stageDecision(policy, managed, command, invocation.argv, invocation.stdinArgs, substitutions);
    let target: ToolTarget | undefined;
    if (spec && decision.action !== "deny") {
      if ("params" in spec) target = spec;
      else {
        const bindings = invocation.argv.filter(arg => arg.startsWith(connectionOption));
        if (bindings.length > 1) throw new Error("Option --connection was supplied twice.");
        target = moduleCallSchema.parse({ call: command, connection: bindings[0]?.slice(connectionOption.length) });
        validateModuleCall(target, cfg, opts.registry, command);
      }
    }
    const tool = target && prepareTool(cfg, target, { command, argv: invocation.argv, stdinArgs }, index > 0, invocation.stdinArgs);
    let preparedCommand: CommandPlan | undefined;
    let operationReview: string[] | undefined;
    let verdict = decision;
    if (!stage.assignment && decision.action !== "deny" && tool?.policy !== "deny" && !invocation.stdinArgs.length && (!tool || tool.input === "none")) {
      try {
        preparedCommand = planStageCommand(cfg, opts.planCommand, command, argv, tool);
        operationReview = await reviewTarget(opts.reviewOperations, tool?.target, tool?.args ?? {}, preparedCommand);
        if (operationReview.length || preparedCommand?.action === "confirm") {
          verdict = { action: "confirm", source: operationReview.length ? "operation-policy" : "command-policy", reason: [...(preparedCommand?.reasons ?? []), ...operationReview].join("; ") };
        }
      } catch (error) {
        verdict = { action: "deny", source: "command-policy", reason: error instanceof Error ? error.message : String(error) };
      }
    }
    const confirmInDirectory = directoryMayChange && !spec && preparedCommand?.target.kind !== "module" && verdict.action === "confirm";
    return { command, confirmInDirectory, assignment: stage.assignment, builtin, separatorBefore: stage.separatorBefore, managed, ...invocation, stdinArgs, bindings, location, ...verdict, kind: builtin ?? (spec || owned ? "tool" : "process"), tool, preparedCommand, operationReview };
  };
  type PreparedStage = Awaited<ReturnType<typeof prepareStage>>;
  const allStages: PreparedStage[] = [];
  const groups = new Map<PipelineStage[], PreparedStage[][]>();
  async function prepareGroup(parsed: PipelineStage[], scope: string, directoryMayChange = false) {
    let pipeline: PreparedStage[] = [];
    const pipelines = [pipeline];
    groups.set(parsed, pipelines);
    for (const [i, stage] of parsed.entries()) {
      const location = scope + (i + 1);
      for (const [index, parts] of stage.substitutions ?? []) {
        let ordinal = 0;
        for (const part of parts) {
          if (typeof part !== "string" && "stages" in part) await prepareGroup(part.stages, `${location} (arg ${index + 1}, substitution ${++ordinal}) / `, directoryMayChange);
        }
      }
      if (stage.separatorBefore === ";") {
        pipeline = [];
        pipelines.push(pipeline);
      }
      const prepared = await prepareStage(stage, pipeline.length, location, directoryMayChange);
      if (prepared.builtin === "cd" && !pipeline.length && (!parsed[i + 1] || parsed[i + 1].separatorBefore)) directoryMayChange = true;
      pipeline.push(prepared);
      allStages.push(prepared);
    }
  }
  const root = parsePipeline(script, opts.vars);
  await prepareGroup(root, "");
  const plan = allStages.map(({ tool, preparedCommand, bindings, managed: _managed, operationReview: _review, ...stage }) => {
    const validateAtDispatch = bindings.length > 0 || (!!tool && tool.input !== "none");
    const effective = selectAction([{ action: stage.action }, { action: tool?.policy ?? "allow" }], "allow");
    const action = effective !== "deny" && validateAtDispatch ? "pending" : effective;
    const reasons = [stage.reason];
    if (tool && tool.policy !== "allow") {
      reasons.push(`${"params" in tool.target ? "published tool" : "module call"} policy: ${tool.policy}`);
    }
    if (action === "pending") reasons.push(bindings.some(binding => binding.parts)
      ? "final arguments depend on a variable or command substitution" : "final arguments depend on the previous stage's stdout");
    const argv = [...stage.argv];
    for (const { index, parts } of bindings) {
      if (parts) argv[index] = argv[index].slice(0, -stdinMarker.length) + parts.map(part =>
        typeof part === "string" ? part : part.quoted ? `"${part.source}"` : part.source).join("");
    }
    return { ...stage, argv, action, reason: reasons.join("; "), validateAtDispatch,
      ...(preparedCommand && { parsed: preparedCommand.parsed, connection: preparedCommand.connection,
        destination: preparedCommand.target.kind === "module"
          ? { tool: prefixedName(cfg, preparedCommand.target.tool), args: preparedCommand.target.args }
          : { command: tool && "command" in tool.target ? tool.target.command : stage.command, argv: preparedCommand.target.argv } }),
      ...(tool && { input: tool.input, toolPolicy: tool.policy, args: tool.args,
        target: toolTarget(tool.target, tool.input === "none" ? tool.args : undefined) }),
    };
  });
  const denied = plan.findIndex(stage => stage.action === "deny");
  if (opts.dryRun) {
    const lines = plan.map(stage => `${stage.location}. ${stage.separatorBefore ? "; " : ""}${stage.command} (${stage.kind}): ${stage.action} — ${stage.reason}`);
    return { ...(denied >= 0 && { isError: true }), structuredContent: { dryRun: true, stages: plan },
      content: [{ type: "text", text: ["[DRY RUN]", ...lines].join("\n") }] };
  }
  if (denied >= 0) return {
    isError: true, structuredContent: { stages: plan },
    content: [{ type: "text", text: `Pipeline denied at stage ${plan[denied].location} (${plan[denied].command}). ${plan[denied].reason}` }],
  };
  const needsStaticApproval = allStages.some(stage => !stage.confirmInDirectory && !stage.bindings.length && (!stage.tool || stage.tool.input === "none")
    && (stage.action === "confirm" || stage.tool?.policy === "confirm"));
  if (needsStaticApproval) await opts.confirm({ stages: plan });
  const initialCwd = process.cwd();
  const env = { ...process.env, ...opts.env };
  // Command lookup belongs to the profile. cd changes file operands, not the
  // meaning of relative entries in the server's executable search path.
  if (env.PATH !== undefined) env.PATH = env.PATH.split(path.delimiter).map(dir => path.isAbsolute(dir) ? dir : path.resolve(initialCwd, dir)).join(path.delimiter);
  const shell = policy.shell?.includes(path.sep) || policy.shell?.includes("/") ? path.resolve(initialCwd, policy.shell) : policy.shell;
  const initialScope: PipelineScope = {
    cwd: initialCwd, pwd: initialCwd, previousCwd: env.OLDPWD, variables: new Map([["PWD", initialCwd], ...Object.entries(opts.vars ?? {})]),
  };

  async function executeGroup(parsed: PipelineStage[], scope: PipelineScope, capture: true, assignmentExit?: (error?: PipelineExitError) => void): Promise<Buffer>;
  async function executeGroup(parsed: PipelineStage[], scope: PipelineScope, capture: false): Promise<CallToolResult>;
  async function executeGroup(parsed: PipelineStage[], scope: PipelineScope, capture: boolean, assignmentExit?: (error?: PipelineExitError) => void): Promise<CallToolResult | Buffer> {
    const pipelines = groups.get(parsed)!;
    if (pipelines.length === 1 && !assignmentExit) return executePipeline(pipelines[0], scope, capture);
    let lastFailure: PipelineExitError | undefined;
    async function* outputs() {
      for (const stages of pipelines) {
        lastFailure = undefined;
        yield await executePipeline(stages, scope, true, error => { lastFailure = error; });
        if (lastFailure && opts.stopOnError) break;
      }
    }
    const output = await collectOutput(outputs());
    assignmentExit?.(lastFailure);
    if (lastFailure && (!assignmentExit || opts.stopOnError)) {
      const error = lastFailure.message;
      throw new Error(output.length ? `${error}\nstdout:\n${output.toString("utf8")}` : error);
    }
    return capture ? output : { content: [{ type: "text", text: output.toString("utf8") }] };
  }
  async function executePipeline(stages: PreparedStage[], scope: PipelineScope, capture: true, recordExit?: (error: PipelineExitError) => void): Promise<Buffer>;
  async function executePipeline(stages: PreparedStage[], scope: PipelineScope, capture: boolean): Promise<CallToolResult | Buffer>;
  async function executePipeline(stages: PreparedStage[], scope: PipelineScope, capture: boolean, recordExit?: (error: PipelineExitError) => void): Promise<CallToolResult | Buffer> {
    let data: Buffer = Buffer.alloc(0);
    let i = 0;
    const processEnv = { ...env, PWD: scope.pwd, OLDPWD: scope.previousCwd };
    function processFailure(error: unknown): Buffer {
      if (!recordExit || !(error instanceof PipelineExitError)) throw error;
      recordExit(error);
      // Only the last stage's stdout is output of this pipeline.
      const output = i === stages.length ? error.stdout : Buffer.alloc(0);
      i = stages.length;
      return output;
    }
    function runProcesses(group: PipelineStage[], input: Buffer | AsyncIterable<Buffer>, stopSource?: () => void) {
      return runBashProcesses(group, input, processEnv, opts.signal, stopSource, shell, scope.cwd).catch(processFailure);
    }
    async function resolveStage(stage: PreparedStage) {
      opts.signal.throwIfAborted();
      const dynamic = stage.bindings.length > 0;
      const argv = await bindArguments(stage.argv, stage.bindings, data, scope, false,
        nested => executeGroup(nested, childScope(scope), true));
      const { action, reason } = dynamic ? stageDecision(policy, stage.managed, stage.command, argv) : stage;
      if (action === "deny") throw new Error(`Pipeline policy denied the resolved arguments. ${reason}`);
      let target = stage.tool?.target;
      let args = stage.tool ? toolArgs(stage.tool, data, argv, dynamic) : {};
      const prepared = stage.preparedCommand ?? planStageCommand(cfg, opts.planCommand, stage.command, argv, stage.tool, args);
      if (!target && prepared?.target.kind === "module") {
        target = prepared.target.tool;
        args = prepared.target.args;
      }
      let review = stage.operationReview;
      let needsApproval = action === "confirm" || prepared?.action === "confirm";
      if (target) {
        const toolPolicy = toolAction(cfg, target, args);
        if (toolPolicy === "deny") throw new Error(`${"params" in target ? "Published tool" : "Module call"} policy denied the supplied arguments.`);
        review ??= await reviewTarget(opts.reviewOperations, target, args, prepared);
        needsApproval ||= toolPolicy === "confirm" || review.length > 0;
        if (needsApproval && (dynamic || stage.tool && stage.tool.input !== "none")) {
          await opts.confirm({ tool: stage.command, args, target: prepared?.target ?? toolTarget(target, args), reasons: [...(prepared?.reasons ?? []), ...review] });
        }
      } else if (stage.confirmInDirectory || dynamic && needsApproval) {
        await opts.confirm({ command: stage.command, cwd: scope.cwd, argv, target: prepared?.target, reasons: prepared?.reasons });
      }
      return { argv, target, args, prepared, review, needsApproval };
    }

    // An adapter can resolve to a module only after argument expansion. Keep that
    // invocation for the next iteration so a substitution or approval runs once.
    let pending: Awaited<ReturnType<typeof resolveStage>> | undefined;
    async function takeFollowingProcesses() {
      const group: PipelineStage[] = [];
      while (i < stages.length) {
        const next = stages[i];
        if (next.tool || next.builtin || next.stdinArgs.length || next.preparedCommand?.target.kind === "module") break;
        let resolved;
        try {
          resolved = await resolveStage(next);
        } catch (error) {
          throw new Error(`Pipeline stage ${next.location} (${next.command}): ${error instanceof Error ? error.message : String(error)}`);
        }
        if (resolved.target) {
          pending = resolved;
          break;
        }
        group.push(processStage({ command: next.command, argv: resolved.argv, preparedCommand: resolved.prepared }));
        i++;
      }
      return group;
    }

    while (i < stages.length) {
      opts.signal.throwIfAborted();
      const start = i;
      const stage = stages[i++];
      try {
        if (stage.assignment) {
          let assignmentFailure: PipelineExitError | undefined;
          const argv = await bindArguments(stage.argv, stage.bindings, data, scope, true,
            nested => executeGroup(nested, childScope(scope), true, error => { assignmentFailure = error; }));
          if (stages.length === 1) scope.variables.set(stage.assignment, argv[0]);
          data = Buffer.alloc(0);
          if (assignmentFailure) data = processFailure(new PipelineExitError(assignmentFailure.code, data, assignmentFailure.stderr));
          continue;
        }
        const { argv, target, args, prepared, review, needsApproval } = pending ?? await resolveStage(stage);
        pending = undefined;
        if (target) {
          opts.signal.throwIfAborted();
          // The exact invocation already received approval, either in the static plan or with resolved stdin.
          const pipeOutput = capture || i < stages.length || stage.fields.length > 0;
          const following = stage.fields.length ? [] : await takeFollowingProcesses();
          let streamed = false;
          const consume: StreamConsumer | undefined = pipeOutput && !stage.fields.length ? async (chunks, stopSource) => {
            data = following.length ? await runProcesses(following, chunks, stopSource) : await collectOutput(chunks);
            streamed = true;
          } : undefined;
          opts.signal.throwIfAborted();
          const result = await opts.invoke(target, args, needsApproval ? async () => {} : opts.confirm, pipeOutput, consume, prepared, review);
          if (result.isError) throw new Error(result.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n") || "Tool failed.");
          if (streamed) continue;
          if (!pipeOutput) return result;
          const text = pipeToolOutput(result, stage.fields);
          if (Buffer.byteLength(text) > pipelineOutputLimit) {
            throw new Error("Tool output exceeds the pipeline input limit.");
          }
          data = Buffer.from(text);
          if (following.length) data = await runProcesses(following, data);
        } else {
          opts.signal.throwIfAborted();
          if (stage.builtin === "cd") {
            const cdArgs = prepared?.target.kind === "process" ? prepared.target.argv : argv;
            data = await runShellCd(cdArgs, processEnv, opts.signal, scope.cwd, shell).then(({ directory, logical, stdout }) => {
              if (stages.length === 1) {
                scope.variables.set("OLDPWD", scope.pwd);
                scope.variables.set("PWD", logical);
                scope.previousCwd = scope.pwd;
                scope.pwd = logical;
                scope.cwd = directory;
              }
              return stdout;
            }).catch(processFailure);
            continue;
          }
          const group = [processStage({ command: stage.command, argv, preparedCommand: prepared }), ...await takeFollowingProcesses()];
          data = await runProcesses(group, stage.stdinArgs.length ? Buffer.alloc(0) : data);
        }
      } catch (error) {
        throw new Error(`Pipeline stage ${stage.location} (${stages.slice(start, i).map(s => s.command).join(" | ")}): ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return capture ? data : { content: [{ type: "text", text: data.toString("utf8") }] };
  }
  return executeGroup(root, initialScope, false);
}
