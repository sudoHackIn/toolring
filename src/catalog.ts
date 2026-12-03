import { operationMetadataSchema, prefixedName, type ToolringConfig } from "./config.js";
import { configDirectory, resolveModuleLoader, type ModuleRegistry } from "./modules.js";
import type { PreparedConnection } from "./connections.js";

/** Inspect registered exports without invoking an operation or opening a connection. */
export async function inspectCatalog(
  alias: string | undefined, cfg: ToolringConfig, registry: ModuleRegistry,
  configPath: string | undefined, connections: ReadonlyMap<string, PreparedConnection>,
) {
  if (alias === undefined) {
    return { modules: [...new Set(cfg["enabled-modules"] ?? [...registry.keys(), ...Object.keys(cfg.modules ?? {})])].sort() };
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
      const publishedAs: string[] = [];
      const usedInSteps: string[] = [];
      for (const tool of cfg.tools) {
        const publicName = prefixedName(cfg, tool);
        if (tool.call === call) publishedAs.push(publicName);
        else if (tool.steps?.some(step => step.call === call)) usedInSteps.push(publicName);
      }
      const details = Object.hasOwn(metadata.data, name) ? metadata.data[name] : undefined;
      return { call, ...details, publishedAs, usedInSteps };
    });
  return { module: alias, connections: bindings, operations };
}
