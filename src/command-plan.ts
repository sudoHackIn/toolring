import type { PreparedConnection } from "./connections.js";
import path from "node:path";
import { z } from "zod";
import { matchingRules, moduleAction, selectAction, type Action } from "./call-policy.js";
import {
  bashToolName, commandNamePattern, effectiveCallPolicy, managementToolNames, moduleCalls, operationPolicies,
  prefixedName, type ModuleCall, type ToolSpec, type ToolringConfig,
} from "./config.js";
import type { OperationValidator, PolicyVerdict, CommandAdapter, CommandValidation, ModuleCommandAdapter } from "./module-contract.js";
import { builtinModules, configDirectory, fileModuleLoader, resolveModuleLoader, splitModuleCall, type ModuleRegistry } from "./modules.js";
import { buildZodShape } from "./schema.js";

type Destination = { kind: "process"; argv: string[] }
  | { kind: "module"; tool: ToolSpec; args: Record<string, unknown> };

export interface CommandPlan {
  parsed: unknown;
  connection?: string;
  action: "allow" | "confirm";
  reasons: string[];
  target: Destination;
}

export type CommandPlanner = (command: string, argv: string[]) => CommandPlan;

export type ReviewOperations = (calls: readonly ModuleCall[], args: Record<string, unknown>, toolValidators?: readonly string[]) => Promise<string[]>;

export function reviewTarget(review: ReviewOperations, target: ToolSpec | ModuleCall | undefined,
  args: Record<string, unknown>, command?: CommandPlan) {
  if (command?.target.kind === "module") {
    target = command.target.tool;
    args = command.target.args;
  }
  if (!target) return [];
  return review("name" in target ? moduleCalls(target) : [target], args, "validators" in target ? target.validators : undefined);
}

function member(exports: Record<string, unknown>, group: string, key: string): unknown {
  const table = exports[group];
  if (table && typeof table === "object" && Object.hasOwn(table, key)) return Reflect.get(table, key);
}

type Validator<Input> = {
  ref: string;
  validate(input: Input): { action: Action; reason?: string };
};

function reviewValidators<Input>(validators: Validator<Input>[], input: Input, subject: string) {
  const reasons: string[] = [];
  for (const { ref, validate } of validators) {
    const verdict = validate(structuredClone(input));
    collectVerdict(reasons, ref, subject, verdict);
  }
  return reasons;
}

function collectVerdict(reasons: string[], ref: string, subject: string, verdict: PolicyVerdict) {
  if (!verdict || !["allow", "confirm", "deny"].includes(verdict.action)) throw new Error(`Invalid verdict from ${ref}.`);
  if (verdict.action === "deny") throw new Error(`Validator ${ref} denied ${subject}: ${verdict.reason ?? "denied"}`);
  if (verdict.action === "confirm") reasons.push(verdict.reason ?? `Confirmation required by ${ref} for ${subject}`);
}

function publishedTarget(cfg: ToolringConfig, call: string, connection: string | undefined,
  supplied: Record<string, unknown>, reasons: string[]): Destination {
  const matches = cfg.tools.filter(tool => tool.call === call && tool.connection === connection);
  if (matches.length !== 1) throw new Error(`Expected one published tool for ${call} on this connection.`);
  const tool = matches[0];
  const args = z.object(buildZodShape(tool)).strict().parse(supplied);
  const policy = effectiveCallPolicy(cfg);
  if (policy?.scope === "all") {
    const action = moduleAction(policy, { call, connection }, args);
    if (action === "deny") throw new Error(`Call policy denied ${call}.`);
    if (action === "confirm") reasons.push(`Call policy requires confirmation for ${call}`);
  }
  return { kind: "module", tool, args };
}

type Adapter = ModuleCommandAdapter<unknown> | CommandAdapter<unknown>;

function isCommandAdapter(value: unknown): value is Adapter {
  if (!value || typeof value !== "object") return false;
  return "parse" in value && typeof value.parse === "function" && "bind" in value && typeof value.bind === "function"
    && (("operation" in value && typeof value.operation === "function") || ("transform" in value && typeof value.transform === "function"));
}

function moduleCommandPlanner(
  cfg: ToolringConfig, alias: string, name: string, adapter: Adapter,
  connection: string | undefined, settings: PreparedConnection | undefined, ambiguous: boolean,
): CommandPlanner {
  return (command, argv) => {
    if (!connection && (adapter.requiresConnection || ambiguous)) {
      throw new Error(`Select a ${alias} connection for "${name}" with command-connections.${name}.`);
    }
    const parsed = adapter.bind(adapter.parse({ command, argv: [...argv] }), settings?.getSettings());
    const dest = "operation" in adapter ? { ...adapter.operation(parsed), kind: "module" as const } : adapter.transform(parsed, "module");
    if (dest.kind !== "module" || typeof dest.call !== "string" || !/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(dest.call)) {
      throw new Error(`Command "${name}" must resolve to an operation of "${alias}".`);
    }
    const reasons: string[] = [];
    const target = publishedTarget(cfg, `${alias}.${dest.call}`, connection, dest.args, reasons);
    return { parsed, connection, reasons, action: reasons.length ? "confirm" : "allow", target };
  };
}

/** Bind trusted extensions at profile load. Planning never starts a process or opens a service connection. */
export async function preparePlanners(
  cfg: ToolringConfig, opts: { registry?: ModuleRegistry; configPath?: string },
  connections: ReadonlyMap<string, PreparedConnection>, discoverNativeCommand = false,
) {
  const policies = new Map<string, CommandPlanner>();
  const loaded = new Map([...connections.values()].map(connection => [connection.module, connection.exports]));
  async function load(alias: string) {
    let exports = loaded.get(alias);
    if (!exports) {
      exports = await resolveModuleLoader(alias, configDirectory(opts.configPath), cfg, opts.registry ?? builtinModules)();
      loaded.set(alias, exports);
    }
    return exports;
  }

  async function loadValidators<F>(group: "commandValidators", refs: string[]) {
    const validators: { ref: string; validate: F }[] = [];
    for (const ref of refs) {
      const [alias, key] = splitModuleCall(ref);
      const validate = member(await load(alias), group, key);
      if (typeof validate !== "function") throw new Error(`Unknown validator "${ref}" in ${group}.`);
      validators.push({ ref, validate: validate as F });
    }
    return validators;
  }

  const toolPolicy = cfg["tool-policy"];
  const operations = operationPolicies(cfg);
  for (const call of Object.keys(operations)) {
    const [module, operation] = splitModuleCall(call);
    if (Object.hasOwn(cfg["mcp-servers"] ?? {}, module)) continue;
    const exports = await load(module);
    if (!Object.hasOwn(exports, operation) || typeof exports[operation] !== "function") {
      throw new Error(`Unknown operation "${call}" in the configured operation validators.`);
    }
  }
  const validators = new Map<string, OperationValidator>();
  const refs = [
    ...(toolPolicy?.validators ?? []),
    ...(toolPolicy?.rules.flatMap(rule => rule.validators ?? []) ?? []),
    ...Object.values(operations).flatMap(policy => policy.validators),
    ...cfg.tools.flatMap(tool => "validators" in tool ? tool.validators ?? [] : []),
  ];
  for (const ref of new Set(refs)) {
    const [file, key] = ref.split("#");
    const filename = path.resolve(configDirectory(opts.configPath), file);
    const exports = await fileModuleLoader(filename)();
    if (typeof exports[key] !== "function") throw new Error(`Policy file "${filename}" must export function "${key}".`);
    validators.set(ref, exports[key] as OperationValidator);
  }
  const reviewOperations: ReviewOperations = async (calls, args, toolValidators = []) => {
    const reasons: string[] = [];
    const checks = calls.map(target => {
      const rules = toolPolicy ? matchingRules(toolPolicy, target, args) : [];
      if (toolPolicy && selectAction(rules, toolPolicy.default) === "deny") {
        throw new Error(`Call policy denied ${target.call} with these arguments and connection.`);
      }
      const refs = new Set([
        ...(toolPolicy?.validators ?? []),
        ...rules.flatMap(rule => rule.validators ?? []),
        ...(operations[target.call]?.validators ?? []),
        ...toolValidators,
      ]);
      return { target, refs };
    });
    for (const { target: { call, connection }, refs } of checks) {
      for (const ref of refs) {
        const validate = validators.get(ref)!;
        const verdict = await validate(structuredClone({ call, connection, args }), {
          async getClient() {
            const bound = connection && connections.get(connection);
            if (!bound) throw new Error(`Validator ${ref} requires a bound connection for ${call}.`);
            return bound.getClient();
          },
        });
        collectVerdict(reasons, ref, call, verdict);
      }
    }
    return reasons;
  };

  const nativeCommands = new Map<string, { module?: string; connection?: string }>();
  const registry = opts.registry ?? builtinModules;
  // Profiles exposing only named tools can keep their unbound module imports lazy.
  const discoverAll = discoverNativeCommand || cfg["bash-policy"] || cfg["tool-policy"] || cfg["command-connections"]
    || cfg.tools.some(tool => tool.command && commandNamePattern.test(tool.command));
  const aliases = cfg["enabled-modules"] ?? (discoverAll
    ? new Set([...registry.keys(), ...Object.keys(cfg.modules ?? {})]) : [...loaded.keys()]);
  const published = new Set(cfg.tools.map(tool => prefixedName(cfg, tool)));
  const bindings = new Map(Object.entries(cfg["command-connections"] ?? {}));
  const legacyPolicies = new Map(Object.entries(cfg["command-policies"] ?? {}));
  for (const alias of aliases) {
    if (Object.hasOwn(cfg["mcp-servers"] ?? {}, alias)) continue;
    const adapters = (await load(alias)).commandAdapters;
    if (adapters === undefined) continue;
    if (!adapters || typeof adapters !== "object" || Array.isArray(adapters)) throw new Error(`Invalid commandAdapters in "${alias}".`);
    const candidates = [...connections].filter(([, conn]) => conn.module === alias).map(([name]) => name);
    for (const [name, adapter] of Object.entries(adapters)) {
      if (!commandNamePattern.test(name) || managementToolNames.has(name) || [bashToolName, "toolring_help"].includes(name)
        || (name.includes(".") && Object.hasOwn(cfg["mcp-servers"] ?? {}, splitModuleCall(name)[0]))
        || published.has(name) || nativeCommands.has(name)) throw new Error(`Ambiguous or reserved command "${name}" in module "${alias}".`);
      const legacy = legacyPolicies.get(name);
      if (legacy && legacy.parser !== alias) throw new Error(`Command "${name}" belongs to module "${alias}".`);
      if (!isCommandAdapter(adapter)) throw new Error(`Invalid adapter for "${name}" in module "${alias}".`);
      const explicit = bindings.get(name);
      if (explicit && !candidates.includes(explicit)) throw new Error(`command-connections.${name} must name a connection for "${alias}".`);
      const connection = explicit ?? (candidates.length === 1 ? candidates[0] : undefined);
      nativeCommands.set(name, { module: alias, connection });
      if (legacy) continue;
      const settings = connection ? connections.get(connection) : undefined;
      policies.set(name, moduleCommandPlanner(cfg, alias, name, adapter, connection, settings, candidates.length > 1));
    }
  }
  for (const name of bindings.keys()) {
    if (!nativeCommands.has(name)) throw new Error(`command-connections.${name}: no enabled module owns this command.`);
  }

  for (const [name, policy] of legacyPolicies) {
    nativeCommands.set(name, { module: policy.parser, connection: policy.connection });
    let adapter: CommandAdapter<unknown> | undefined;
    if (policy.parser) {
      adapter = member(await load(policy.parser), "commandAdapters", name) as typeof adapter;
      if (!adapter || [adapter.parse, adapter.bind, adapter.transform].some(fn => typeof fn !== "function")) {
        throw new Error(`Missing command adapter "${name}" in module "${policy.parser}".`);
      }
      if (adapter.requiresConnection && !policy.connection) throw new Error(`Command "${name}" requires a connection.`);
    }
    const validators = await loadValidators<Validator<CommandValidation>["validate"]>("commandValidators", policy.validators);
    const connection = policy.connection ? connections.get(policy.connection) : undefined;
    policies.set(name, (command, argv) => {
      const input = { command, argv: [...argv] };
      const parsed = adapter ? adapter.bind(adapter.parse(input), connection?.getSettings()) : input;
      const reasons = reviewValidators(validators, { ...input, connection: policy.connection, parsed }, name);
      const destination = adapter ? adapter.transform(parsed, policy.backend) : { kind: "process" as const, argv };
      if (destination.kind !== policy.backend) throw new Error(`Unexpected backend for ${name}.`);
      let target: Destination;
      if (destination.kind === "process") {
        target = { kind: "process", argv: z.array(z.string().refine(v => !v.includes("\0"))).parse(destination.argv) };
      } else {
        // Resolve one published schema. Never give an adapter access to an unpublished export.
        const call = destination.call.includes(".") ? destination.call : `${policy.parser}.${destination.call}`;
        target = publishedTarget(cfg, call, policy.connection, destination.args, reasons);
      }
      return { parsed, connection: policy.connection, action: reasons.length ? "confirm" : "allow", reasons, target };
    });
  }

  const planCommand: CommandPlanner = (command, argv) => policies.get(path.basename(command))?.(command, argv)
    ?? { parsed: { command, argv }, action: "allow", reasons: [], target: { kind: "process", argv } };
  return { planCommand, reviewOperations, nativeCommands };
}
