import { operationMetadataSchema, prefixedName, type ToolringConfig } from "./config.js";
import { configDirectory, moduleAvailabilityError, resolveModuleLoader, type ModuleRegistry } from "./modules.js";
import type { PreparedConnection } from "./connections.js";
import { operationName, type McpUpstream } from "./mcp-servers.js";

/** Inspect registered exports without invoking an operation. */
export async function inspectCatalog(
  alias: string | undefined, cfg: ToolringConfig, registry: ModuleRegistry,
  configPath: string | undefined, connections: ReadonlyMap<string, PreparedConnection>,
  upstreams: ReadonlyMap<string, McpUpstream>, signal?: AbortSignal,
) {
  if (alias === undefined) {
    return { modules: [...new Set(cfg["enabled-modules"] ?? [...registry.keys(), ...Object.keys(cfg.modules ?? {}), ...upstreams.keys()])].sort() };
  }
  const problem = moduleAvailabilityError(alias, cfg, registry);
  if (problem) throw new Error(problem);
  const upstream = upstreams.get(alias);
  if (upstream) {
    const tools = await upstream.list(signal);
    return { module: alias, connections: [], operations: tools.map(tool => {
      const call = `${alias}.${operationName(tool.name)}`;
      return { call, description: tool.description, inputSchema: tool.inputSchema, outputSchema: tool.outputSchema, ...usage(cfg, call) };
    }) };
  }
  const load = resolveModuleLoader(alias, configDirectory(configPath), cfg, registry);
  const bindings = Object.keys(cfg.connections ?? {}).filter(name => cfg.connections?.[name].module === alias).sort();
  const exports = connections.get(bindings[0])?.exports ?? await load();
  if (typeof exports !== "object" || exports === null) throw new Error(`Expected exports from module "${alias}".`);

  const metadata = operationMetadataSchema.safeParse(
    typeof exports.operationMetadata === "function" ? {} : exports.operationMetadata ?? {},
  );
  if (!metadata.success) throw new Error(`Invalid operationMetadata for module "${alias}": ${metadata.error.message}`);

  const operations = Object.keys(exports).sort()
    .filter(name => name !== "default" && /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(name) && typeof exports[name] === "function")
    .map(name => {
      const call = `${alias}.${name}`;
      const details = Object.hasOwn(metadata.data, name) ? metadata.data[name] : undefined;
      return { call, ...details, ...usage(cfg, call) };
    });
  return { module: alias, connections: bindings, operations };
}

function usage(cfg: ToolringConfig, call: string) {
  const publishedAs: string[] = [];
  const usedInSteps: string[] = [];
  for (const tool of cfg.tools) {
    const publicName = prefixedName(cfg, tool);
    if (tool.call === call) publishedAs.push(publicName);
    else if (tool.steps?.some(step => step.call === call)) usedInSteps.push(publicName);
  }
  return { publishedAs, usedInSteps };
}
