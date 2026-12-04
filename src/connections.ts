import { ConfigError, moduleCalls, type ToolringConfig } from "./config.js";
import type { ConnectionDefinition } from "./module-contract.js";
import { builtinModules, configDirectory, resolveModuleLoader, splitModuleCall, type ModuleRegistry } from "./modules.js";

export interface PreparedConnection {
  module: string;
  exports: Record<string, unknown>;
  getSettings(): Readonly<Record<string, unknown>>;
  getClient(): Promise<unknown>;
}

interface ConnectionOptions {
  configPath?: string;
  registry?: ModuleRegistry;
}

/** Validate module settings and defer client creation until a tool needs them. */
export async function prepareConnections(
  cfg: ToolringConfig,
  opts: ConnectionOptions = {},
): Promise<Map<string, PreparedConnection>> {
  const configDir = configDirectory(opts.configPath);
  const registry = opts.registry ?? builtinModules;
  const modules = new Map<string, Record<string, unknown>>();
  const prepared = new Map<string, PreparedConnection>();
  const scope = Object.freeze({});

  for (const [name, { module, ...settings }] of Object.entries(cfg.connections ?? {})) {
    try {
      let exports = modules.get(module);
      if (exports === undefined) {
        exports = await resolveModuleLoader(module, configDir, cfg, registry)();
        modules.set(module, exports);
      }
      const definition = exports?.connection as Partial<ConnectionDefinition<Record<string, unknown>, unknown>> | undefined;
      if (typeof definition?.schema?.safeParse !== "function" || typeof definition.connect !== "function") {
        throw new Error(`Module "${module}" must export a connection definition with schema.safeParse and connect.`);
      }
      const result = definition.schema.safeParse(settings);
      if (!result.success) {
        const issues = result.error.issues.map(issue => {
          const field = [`connections`, name, ...issue.path.map(String)].join(".");
          return `  - ${field}: ${issue.message}`;
        });
        throw new ConfigError(`Invalid connection settings:\n${issues.join("\n")}`);
      }

      const connect = definition.connect.bind(definition);
      let client: Promise<unknown> | undefined;
      let resolvedSettings: Record<string, unknown> | undefined;
      const getSettings = () => resolvedSettings ??= definition.resolveSettings?.(result.data) ?? result.data;
      prepared.set(name, {
        module,
        exports,
        getSettings,
        getClient() {
          client ??= Promise.resolve().then(() => connect(getSettings(), scope)).catch(error => {
            client = undefined;
            throw new Error(`Connection "${name}" failed to initialize.`, { cause: error });
          });
          return client;
        },
      });
    } catch (error) {
      if (error instanceof ConfigError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new ConfigError(`connections.${name}: ${message}`);
    }
  }
  await validateConnectionToolCalls(cfg, prepared, opts);
  return prepared;
}

/** Check the operation exports for bound calls without creating connection clients. */
export async function validateConnectionToolCalls(
  cfg: ToolringConfig,
  prepared: ReadonlyMap<string, PreparedConnection>,
  opts: ConnectionOptions,
): Promise<void> {
  const configDir = configDirectory(opts.configPath);
  const registry = opts.registry ?? builtinModules;
  const modules = new Map([...prepared.values()].map(({ module, exports }) => [module, exports]));
  for (const tool of cfg.tools) {
    for (const [index, step] of moduleCalls(tool).entries()) {
      if (step.connection === undefined) continue;
      const label = `Tool "${tool.name}"${tool.steps ? ` step ${index + 1}` : ""}`;
      if (!prepared.has(step.connection)) throw new ConfigError(`${label}: unknown connection "${step.connection}".`);
      const [alias, exportName] = splitModuleCall(step.call);
      let exports = modules.get(alias);
      if (exports === undefined) {
        try {
          exports = await resolveModuleLoader(alias, configDir, cfg, registry)();
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new ConfigError(`${label}: could not load module "${alias}": ${message}`);
        }
        modules.set(alias, exports);
      }
      if (typeof exports !== "object" || exports === null || !Object.hasOwn(exports, exportName)
        || typeof exports[exportName] !== "function") {
        throw new ConfigError(`${label}: expected a function export at "${step.call}".`);
      }
    }
  }
}
