/**
 * toolring — declarative config schema & validation.
 *
 * A config file exposes commands and Node.js handlers as MCP tools.
 */
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { bashWhen } from "./bash-when.js";
import { argumentPattern, commandMatch, optionRequirement } from "./argv-policy.js";
import { parseToolTokens } from "./pipeline-io.js";
import { builtinModules, isModulePackage, moduleAvailabilityError, moduleAliasPattern, splitModuleCall, type ModuleRegistry } from "./modules.js";

/* ------------------------------------------------------------------ */
/* Schema                                                              */
/* ------------------------------------------------------------------ */

const envVarName = /^[A-Za-z_][A-Za-z0-9_]*$/;
const moduleAlias = z.string().regex(moduleAliasPattern, "must be snake_case");
const policyAction = z.enum(["allow", "deny", "confirm"]);
const commandCondition = z.record(
  z.string().regex(/^[a-z][a-zA-Z0-9_]*$/),
  z.union([z.string(), z.number().finite(), z.boolean()]),
).refine(condition => Object.keys(condition).length > 0, "when requires at least one parameter");
const modulePath = z.string().refine(filename => filename.endsWith(".mjs") && !/[\0\r\n]/.test(filename), {
  message: "must be a local .mjs path",
});
const moduleSource = z.string().refine(source => !/[\0\r\n]/.test(source)
  && (isModulePackage(source) || /\.(?:mjs|cjs|js)$/.test(source) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(source)), {
  message: "must be a JavaScript file path or an installed npm package name",
});

const inputParamSchema = z.object({
  /** Parameter name shown to the agent. */
  name: z.string().regex(/^[a-z][a-zA-Z0-9_]*$/, "must be lowerCamelCase identifier"),
  aliases: z.array(z.string().regex(/^-[A-Za-z]$/, "expected a short flag such as -f")).optional(),
  /** Human description — the agent reads this to decide how to use it. */
  description: z.string().optional(),
  type: z.enum(["string", "number", "boolean"]).default("string"),
  required: z.boolean().default(false),
  /** For string params: allow-list of accepted values (rendered as an enum). */
  enum: z.array(z.string()).optional(),
  /** Default value used when the agent omits the param. */
  default: z.union([z.string(), z.number(), z.boolean()]).optional(),
});

const commandParamSchema = inputParamSchema.extend({
  /** CLI flag the value will be attached to, e.g. "--format". Omit for positional. */
  flag: z.string().optional(),
  /** For string params: attach value with "=" instead of a separate argv token. */
  equalsForm: z.boolean().default(false),
  /** Only meaningful for boolean: emit this literal token when true (e.g. "--verbose"). */
  trueFlag: z.string().optional(),
  /**
   * Where the flag tokens go in argv:
   * - "global": right after the executable, before spec.args (e.g. git -C <path> log)
   * - "local" (default): after spec.args (the common case)
   */
  placement: z.enum(["global", "local"]).default("local"),
  /** For string params: when set, the value is passed as a single positional arg. */
  positional: z.boolean().default(false),
});

const baseToolSchema = z.object({
  /** Name of the MCP tool (also used in error messages). */
  name: z.string().regex(/^[a-z][a-z0-9_]*$/, "must be snake_case"),
  /** One-sentence description the agent reads. */
  description: z.string().min(1),
});

export const commandToolSchema = baseToolSchema.extend({
  handler: z.never().optional(),
  call: z.never().optional(),
  connection: z.never().optional(),
  steps: z.never().optional(),
  /** Executable to run, e.g. "ffmpeg". Resolved against PATH. */
  command: z.string().min(1),
  "command-policy": z.object({
    default: policyAction.default("deny"),
    rules: z.array(z.object({ when: commandCondition, action: policyAction }).strict()).default([]),
  }).strict().optional(),
  /** Literal argv tokens placed before every parameter, e.g. ["-i"]. */
  args: z.array(z.string()).default([]),
  params: z.array(commandParamSchema).default([]),
  /** Working directory for the command. */
  cwd: z.string().optional(),
  /** Kill the process after this many milliseconds. Default 30_000. */
  timeoutMs: z.number().int().positive().max(600_000).default(30_000),
  /** When true, stdout is expected to be JSON and is returned as a structured result. */
  jsonOutput: z.boolean().default(false),
  /** When true, also return stderr in the tool result. Default false. */
  includeStderr: z.boolean().default(false),
});

const nodeParamSchema = inputParamSchema.extend({
  type: z.enum(["string", "number", "boolean", "string[]"]).default("string"),
  default: inputParamSchema.shape.default.unwrap().or(z.array(z.string()).min(1)).optional(),
}).strict();

export const operationMetadataSchema = z.record(z.object({
  description: z.string().min(1),
  params: z.array(nodeParamSchema).optional(),
  example: z.record(z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])).optional(),
}).strict());

export type OperationMetadata = z.input<typeof operationMetadataSchema>;

const nodeToolBase = baseToolSchema.extend({
  command: z.never().optional(),
  params: z.array(nodeParamSchema).default([]),
}).strict();

const handlerToolSchema = nodeToolBase.extend({
  handler: modulePath,
  call: z.never().optional(),
  connection: z.never().optional(),
  steps: z.never().optional(),
});

const moduleCallPattern = /^[a-z][a-z0-9_]*\.[A-Za-z_$][A-Za-z0-9_$]*$/u;
const qualifiedCallPattern = /^[a-z][a-z0-9_]*\.[A-Za-z0-9_.$-]+$/u;
export const moduleCallSchema = z.object({
  call: z.string().regex(qualifiedCallPattern, "must have the form module.function"),
  connection: moduleAlias.optional(),
}).strict();

const policyValidators = z.array(z.string().regex(/^([^#]+\.m?js)#[A-Za-z_$][A-Za-z0-9_$]*$/u, "expected a policy file and export, e.g. ./policy.mjs#check")).min(1);

const moduleToolSchema = nodeToolBase.merge(moduleCallSchema).extend({
  validators: policyValidators.optional(),
  handler: z.never().optional(),
  steps: z.never().optional(),
});

const sequenceToolSchema = nodeToolBase.extend({
  validators: policyValidators.optional(),
  handler: z.never().optional(),
  call: z.never().optional(),
  connection: z.never().optional(),
  steps: z.array(moduleCallSchema).nonempty("must contain at least one step"),
});

const toolSchema = z.union([commandToolSchema, handlerToolSchema, moduleToolSchema, sequenceToolSchema], {
  errorMap: (issue, context) => ({
    message: issue.code === "invalid_union"
      ? "Specify one of command, handler (a local .mjs path), call (module.function), or steps, with fields for that tool type."
      : context.defaultError,
  }),
});

export const callToolName = "toolring_call";
export const bashToolName = "run_bash";
export const commandNamePattern = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/u;
export const stageNamePattern = new RegExp(`${commandNamePattern.source}|${qualifiedCallPattern.source}`, "u");
// Zod records silently discard __proto__. Reject it before a condition or argument disappears.
export const moduleArgsSchema = z.record(z.string().refine(key => key !== "__proto__", "unsupported argument name"), z.unknown());
const callRule = moduleCallSchema.extend({
  call: moduleCallSchema.shape.call.or(z.string().regex(/^[a-z][a-z0-9_]*\.\*$/, "must have the form module.*")),
  action: policyAction,
  "allowed-args": z.array(z.string().min(1)).optional(),
  when: moduleArgsSchema.optional(),
});
const callPolicySchema = z.object({
  scope: z.enum(["all", callToolName]).optional(),
  default: policyAction.default("deny"),
  rules: z.array(callRule).default([]),
}).strict();

const externalCommandNames = z.array(z.string().regex(commandNamePattern)).optional();

const operationPoliciesSchema = z.record(z.string().regex(qualifiedCallPattern), z.object({
    validators: policyValidators,
  }).strict());

export const configSchema = z.object({
  "tool-policy": callPolicySchema.omit({ scope: true }).extend({
    validators: policyValidators.optional(),
    rules: z.array(callRule.extend({ validators: policyValidators.optional() })).default([]),
    operations: operationPoliciesSchema.optional(),
  }).optional(),
  "operation-policies": operationPoliciesSchema.optional(),
  "command-connections": z.record(z.string().regex(commandNamePattern), moduleAlias).optional(),
  "command-policies": z.record(z.string().regex(commandNamePattern), z.object({
    parser: moduleAlias.optional(),
    connection: moduleAlias.optional(),
    backend: z.enum(["process", "module"]).default("process"),
    validators: z.array(z.string().regex(moduleCallPattern)).default([]),
  }).strict()).optional(),
  "bash-policy": z.object({
    shell: z.string().min(1).refine(value => !value.includes("\0"), "invalid shell executable").optional(),
    "allowed-commands": externalCommandNames,
    "external-commands": externalCommandNames,
    default: policyAction.default("deny"),
    "command-defaults": z.record(
      z.string().regex(stageNamePattern).refine(name => name !== "__proto__", "unsupported command name"),
      policyAction,
    ).optional(),
    guards: z.array(z.object({
      command: z.string().regex(commandNamePattern),
      subcommand: z.string().regex(commandNamePattern).optional(),
      require: optionRequirement,
    }).strict()).optional(),
    rules: z.array(z.object({
      command: z.string().regex(stageNamePattern),
      argv: z.array(argumentPattern).optional(),
      match: commandMatch.optional(),
      when: bashWhen.optional(),
      action: policyAction,
    }).strict().refine(rule => [rule.argv, rule.match, rule.when].filter(Boolean).length <= 1, "Use only one of argv, match or when in a rule.")).default([]),
    stdin: z.record(z.string(), z.string()).optional(),
  }).strict().optional(),
  "allow-unpublished-tools": z.boolean().optional(),
  "call-policy": callPolicySchema.optional(),
  /** Tool namespace prefix, e.g. "ffmpeg" → tools named "ffmpeg_probe". */
  prefix: z.string().regex(/^[a-z][a-z0-9-]*$/).optional(),
  env: z.record(z.string()).optional(),
  "mcp-servers": z.record(moduleAlias, z.union([
    z.object({ url: z.string().url().regex(/^https?:\/\//i, "expected an HTTP(S) endpoint") }).strict(),
    z.object({ command: z.string().min(1), args: z.array(z.string()).optional(), env: z.record(z.string()).optional() }).strict(),
  ])).optional(),
  modules: z.record(moduleAlias, moduleSource).optional(),
  "enabled-modules": z.array(moduleAlias).optional(),
  connections: z.record(moduleAlias, z.object({ module: moduleAlias }).passthrough()).optional(),
  tools: z.array(toolSchema), // may be empty in auto-discovery server mode
});

export type Param = z.infer<typeof commandParamSchema>;
export type CommandToolSpec = z.infer<typeof commandToolSchema>;
export type ModuleCall = z.infer<typeof moduleCallSchema>;
export type NodeToolSpec = z.infer<typeof handlerToolSchema> | z.infer<typeof moduleToolSchema> | z.infer<typeof sequenceToolSchema>;
export type ToolSpec = z.infer<typeof toolSchema>;
export type ToolringConfig = z.infer<typeof configSchema>;

export function externalCommandList(policy: ToolringConfig["bash-policy"]) {
  const allowed = policy?.["allowed-commands"];
  const legacy = policy?.["external-commands"];
  if (allowed && legacy) {
    throw new ConfigError("Specify only one of bash-policy.allowed-commands and its alias external-commands.");
  }
  if (allowed) return { source: "allowed-commands", commands: allowed };
  if (legacy) return { source: "external-commands", commands: legacy };
}

/** New profiles always authorize the canonical operation across entry points. */
export function effectiveCallPolicy(cfg: ToolringConfig) {
  const policy = cfg["tool-policy"];
  return policy ? { scope: "all" as const, default: policy.default, rules: policy.rules } : cfg["call-policy"];
}

export function operationPolicies(cfg: ToolringConfig) {
  return cfg["tool-policy"]?.operations ?? cfg["operation-policies"] ?? {};
}

export const reloadToolName = "toolring_reload";
export const catalogToolName = "toolring_catalog";
export const managementToolNames = new Set([reloadToolName, catalogToolName, callToolName]);

export function prefixedName(cfg: ToolringConfig, tool: ToolSpec): string {
  return cfg.prefix ? `${cfg.prefix}_${tool.name}` : tool.name;
}

export function moduleCalls(tool: ToolSpec): readonly ModuleCall[] {
  const { call, connection, steps } = tool;
  return steps ?? (call === undefined ? [] : [{ call, connection }]);
}

/** With an explicit module list, module.function stages keep their meaning even when disabled. */
export function pipelineModuleAlias(name: string, cfg: ToolringConfig): string | undefined {
  const [alias] = splitModuleCall(name);
  if (qualifiedCallPattern.test(name) && Object.hasOwn(cfg["mcp-servers"] ?? {}, alias)) return alias;
  if (!moduleCallPattern.test(name)) return undefined;
  if (!cfg["allow-unpublished-tools"] && cfg["enabled-modules"] === undefined) return undefined;
  return splitModuleCall(name)[0];
}

/** Policy-only references are dormant until their module is enabled. */
export function policyModuleWarnings(cfg: ToolringConfig, registry: ModuleRegistry): string[] {
  const warnings: string[] = [];
  function check(alias: string | undefined, target: string, location: string) {
    const problem = alias && moduleAvailabilityError(alias, cfg, registry);
    if (problem) warnings.push(`${location}: "${target}" — ${problem}.`);
  }
  const policyKey = cfg["tool-policy"] ? "tool-policy" : "call-policy";
  effectiveCallPolicy(cfg)?.rules.forEach(({ call }, i) => check(splitModuleCall(call)[0], call, `${policyKey}.rules[${i}]`));
  const bash = cfg["bash-policy"];
  function checkCommand(command: string, location: string) {
    check(pipelineModuleAlias(command, cfg), command, location);
  }
  bash?.rules.forEach(({ command }, i) => checkCommand(command, `bash-policy.rules[${i}]`));
  bash?.guards?.forEach(({ command }, i) => checkCommand(command, `bash-policy.guards[${i}]`));
  for (const command of Object.keys(bash?.["command-defaults"] ?? {})) {
    checkCommand(command, "bash-policy.command-defaults");
  }
  return warnings;
}

/* ------------------------------------------------------------------ */
/* Parsing                                                             */
/* ------------------------------------------------------------------ */

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/** Parse a YAML or JSON config string into a validated ToolringConfig. */
export function parseConfig(raw: string, registry: ModuleRegistry = builtinModules): ToolringConfig {
  let data: unknown;
  try {
    data = parseYaml(raw);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new ConfigError(`Failed to parse config as YAML/JSON: ${msg}`);
  }
  if (typeof data !== "object" || data === null) {
    throw new ConfigError("Config must be a YAML/JSON object at the top level.");
  }
  const parsed = configSchema.safeParse(data);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map(i => `  - ${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("\n");
    throw new ConfigError(`Invalid config:\n${issues}`);
  }
  validateToolSet(parsed.data, registry);
  return parsed.data;
}

/** Cross-field validations that zod alone cannot express. */
function validateToolSet(cfg: ToolringConfig, registry: ModuleRegistry): void {
  const bash = cfg["bash-policy"];
  if (cfg["tool-policy"] && (cfg["call-policy"] || cfg["operation-policies"])) {
    throw new ConfigError("Use tool-policy on its own or retain the legacy call-policy and operation-policies.");
  }
  const list = externalCommandList(bash);
  if (bash && list) {
    for (const command of list.commands) {
      if (managementToolNames.has(command) || command === bashToolName || command === "toolring_help") {
        throw new ConfigError(`bash-policy.${list.source}: "${command}" is reserved by Toolring.`);
      }
    }
    if (bash.default !== "deny" || bash.rules.length || bash.guards || bash["command-defaults"]) {
      throw new ConfigError(`bash-policy.${list.source} cannot be combined with legacy Bash rules or defaults.`);
    }
  }
  if ((cfg["tool-policy"] || list || cfg["command-connections"]) && cfg["command-policies"]) {
    throw new ConfigError("Replace legacy command-policies with module adapters before using tool-policy, allowed-commands or command-connections.");
  }
  for (const alias of cfg["enabled-modules"] ?? []) {
    const problem = moduleAvailabilityError(alias, cfg, registry);
    if (problem) throw new ConfigError(`enabled-modules: ${problem}.`);
  }
  for (const alias of Object.keys(cfg["mcp-servers"] ?? {})) {
    if (registry.has(alias) || Object.hasOwn(cfg.modules ?? {}, alias)) throw new ConfigError(`MCP server alias "${alias}" conflicts with a module.`);
  }
  for (const alias of Object.keys(cfg.modules ?? {})) {
    if (registry.has(alias)) {
      throw new ConfigError(`Module alias "${alias}" is reserved for a preloaded module.`);
    }
  }
  for (const [name, { module }] of Object.entries(cfg.connections ?? {})) {
    const problem = moduleAvailabilityError(module, cfg, registry);
    if (problem) throw new ConfigError(`connections.${name}.module: ${problem}.`);
  }
  const validatorsKey = cfg["tool-policy"] ? "tool-policy.operations" : "operation-policies";
  for (const call of Object.keys(operationPolicies(cfg))) {
    validateModuleCall({ call }, cfg, registry, `${validatorsKey}.${call}`);
  }
  for (const [name, policy] of Object.entries(cfg["command-policies"] ?? {})) {
    const label = `command-policies.${name}`;
    if (name.includes(".") && Object.hasOwn(cfg["mcp-servers"] ?? {}, splitModuleCall(name)[0])) {
      throw new ConfigError(`${label}: command name conflicts with the MCP server namespace.`);
    }
    if (!policy.parser && (policy.connection || policy.backend === "module")) {
      throw new ConfigError(`${label}: a connection or module backend requires a parser.`);
    }
    if (policy.connection && cfg.connections?.[policy.connection]?.module !== policy.parser) {
      throw new ConfigError(`${label}: connection must exist and belong to the parser module.`);
    }
    for (const alias of [policy.parser, ...policy.validators.map(ref => splitModuleCall(ref)[0])]) {
      const problem = alias && moduleAvailabilityError(alias, cfg, registry);
      if (problem) throw new ConfigError(`${label}: ${problem}.`);
    }
  }
  for (const [index, rule] of (effectiveCallPolicy(cfg)?.rules ?? []).entries()) {
    const label = `${cfg["tool-policy"] ? "tool-policy" : "call-policy"}.rules[${index}]`;
    validateModuleCall(rule, cfg, registry, label, true);
    const allowed = rule["allowed-args"];
    if (allowed && Object.keys(rule.when ?? {}).some(key => !allowed.includes(key))) {
      throw new ConfigError(`${label}: keys in when must also appear in allowed-args.`);
    }
  }
  const seen = new Set<string>();
  for (const tool of cfg.tools) {
    const name = prefixedName(cfg, tool);
    if (managementToolNames.has(name) || (cfg["bash-policy"] && name === bashToolName)) {
      throw new ConfigError(`Tool name "${name}" is reserved by toolring.`);
    }
    if (seen.has(tool.name)) {
      throw new ConfigError(`Duplicate tool name: "${tool.name}". Tool names must be unique.`);
    }
    seen.add(tool.name);
    if (cfg.prefix && `${cfg.prefix}_${tool.name}`.length > 64) {
      throw new ConfigError(
        `Prefixed tool name "${cfg.prefix}_${tool.name}" exceeds 64 characters (MCP limit).`,
      );
    }
    const paramNames = new Set<string>();
    for (const p of tool.params) {
      if (paramNames.has(p.name)) {
        throw new ConfigError(`Tool "${tool.name}": duplicate param name "${p.name}".`);
      }
      paramNames.add(p.name);
    }
    validateParams(tool);
    if (tool.command === undefined) {
      for (const [index, step] of moduleCalls(tool).entries()) {
        const label = `Tool "${tool.name}"${tool.steps ? ` step ${index + 1}` : ""}`;
        validateModuleCall(step, cfg, registry, label);
      }
      continue;
    }
    for (const rule of tool["command-policy"]?.rules ?? []) {
      for (const [key, value] of Object.entries(rule.when)) {
        const param = tool.params.find(p => p.name === key);
        if (!param || typeof value !== param.type || (param.enum && !param.enum.includes(String(value)))) {
          throw new ConfigError(`Tool "${tool.name}": command-policy condition for "${key}" must match a declared parameter and its type and enum.`);
        }
      }
    }
    for (const p of tool.params) {
      if (p.positional && !p.flag) {
        if (p.type === "boolean") {
          throw new ConfigError(
            `Tool "${tool.name}": positional param "${p.name}" cannot be boolean.`,
          );
        }
        if (p.equalsForm) {
          throw new ConfigError(
            `Tool "${tool.name}": positional param "${p.name}" cannot use equalsForm.`,
          );
        }
      }
      if (p.positional && p.flag) {
        throw new ConfigError(
          `Tool "${tool.name}": param "${p.name}" cannot be both positional and have a flag.`,
        );
      }
      if (p.type === "boolean" && !p.flag && !p.trueFlag) {
        throw new ConfigError(
          `Tool "${tool.name}": boolean param "${p.name}" needs either flag or trueFlag.`,
        );
      }
    }
  }
  for (const [i, guard] of (cfg["bash-policy"]?.guards ?? []).entries()) {
    const alias = pipelineModuleAlias(guard.command, cfg);
    if (cfg.tools.some(tool => prefixedName(cfg, tool) === guard.command) || (alias && !moduleAvailabilityError(alias, cfg, registry))) {
      throw new ConfigError(`bash-policy.guards[${i}] requires an external command.`);
    }
  }
  for (const [i, rule] of (cfg["bash-policy"]?.rules ?? []).entries()) {
    const alias = pipelineModuleAlias(rule.command, cfg);
    if (alias && moduleAvailabilityError(alias, cfg, registry)) continue;
    const tool = cfg.tools.find(tool => prefixedName(cfg, tool) === rule.command) ?? (alias ? { name: rule.command } : undefined);
    if (tool && rule.when) throw new ConfigError(`bash-policy.rules[${i}].when requires an external command.`);
    if (tool && rule.match) throw new ConfigError(`bash-policy.rules[${i}].match requires an external command.`);
    if (!tool || !rule.argv) continue;
    try {
      if (!rule.argv.every((arg): arg is string => typeof arg === "string")) throw new Error("Argument patterns require an external command.");
      const { argv, fields } = parseToolTokens(tool, rule.argv);
      if (fields.length) throw new Error("--field selects output and cannot constrain a tool invocation.");
      rule.argv = argv;
    } catch (error) {
      throw new ConfigError(`bash-policy.rules[${i}].argv: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  for (const [name, param] of Object.entries(cfg["bash-policy"]?.stdin ?? {})) {
    const tool = cfg.tools.find(tool => prefixedName(cfg, tool) === name);
    if (!tool?.params.some(p => p.name === param && p.type === "string")) {
      throw new ConfigError(`bash-policy.stdin.${name}: expected a string parameter of a published tool.`);
    }
  }
  if (cfg.env) {
    for (const key of Object.keys(cfg.env)) {
      if (!envVarName.test(key)) {
        throw new ConfigError(`Invalid environment variable name in env: "${key}".`);
      }
    }
  }
}

/** Resolve the same module and connection names for YAML and direct MCP calls. */
export function validateModuleCall(step: ModuleCall, cfg: ToolringConfig, registry: ModuleRegistry, label: string, policyRule = false): void {
  const [alias, exportName] = splitModuleCall(step.call);
  const problem = moduleAvailabilityError(alias, cfg, registry);
  if (problem && policyRule) return;
  const remote = Object.hasOwn(cfg["mcp-servers"] ?? {}, alias);
  if (remote && step.connection !== undefined) throw new ConfigError(`${label}: MCP server "${alias}" already selects its connection.`);
  if (!remote && (exportName === "default" || (!moduleCallPattern.test(step.call) && !(policyRule && exportName === "*")))) {
    throw new ConfigError(`${label}: call requires a named module export.`);
  }
  if (problem) throw new ConfigError(`${label}: ${problem}.`);
  if (step.connection !== undefined && !Object.hasOwn(cfg.connections ?? {}, step.connection)) {
    throw new ConfigError(`${label}: unknown connection "${step.connection}".`);
  }
}

function validateParams(tool: ToolSpec): void {
  const aliases = new Set<string>();
  for (const p of tool.params) {
    const label = `Tool "${tool.name}": param "${p.name}"`;
    for (const alias of p.aliases ?? []) {
      if (aliases.has(alias)) throw new ConfigError(`${label}: duplicate flag alias "${alias}".`);
      aliases.add(alias);
    }
    if (p.enum && (p.type !== "string" || p.enum.length === 0)) {
      throw new ConfigError(`${label} requires a nonempty enum on a string parameter.`);
    }
    if (p.default === undefined) continue;
    const defaultType = Array.isArray(p.default) ? "string[]" : typeof p.default;
    if (defaultType !== p.type || (p.enum && !p.enum.includes(String(p.default)))) {
      throw new ConfigError(`${label} has a default that does not match its type or enum.`);
    }
  }
}
