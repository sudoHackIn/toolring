import path from "node:path";
import { pathToFileURL } from "node:url";

export type ModuleLoader = () => Promise<Record<string, unknown>>;
export type ModuleRegistry = ReadonlyMap<string, ModuleLoader>;
export const moduleAliasPattern = /^[a-z][a-z0-9_]*$/;

export const builtinModules: ModuleRegistry = new Map<string, ModuleLoader>([
  ["text", () => import("./modules/text.js")],
  ["json", () => import("./modules/json.js")],
]);

export function configDirectory(configPath?: string): string {
  return configPath ? path.dirname(path.resolve(configPath)) : process.cwd();
}

export function fileModuleLoader(filename: string): ModuleLoader {
  const url = pathToFileURL(filename).href;
  return () => import(url);
}

export function resolveModuleLoader(
  alias: string,
  configDir: string,
  localModules: Record<string, string> | undefined,
  registry: ModuleRegistry,
): ModuleLoader {
  const load = registry.get(alias);
  if (load) return load;
  if (localModules && Object.hasOwn(localModules, alias)) {
    return fileModuleLoader(path.resolve(configDir, localModules[alias]));
  }
  throw new Error(`Unknown module alias "${alias}".`);
}

/** Load an operator-provided registry alongside the built-in modules. */
export async function loadModuleRegistry(registryPath: string): Promise<ModuleRegistry> {
  const filename = path.resolve(registryPath);
  const { default: declared }: { default?: unknown } = await import(pathToFileURL(filename).href).catch(error => {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot load module registry ${filename}: ${message}`, { cause: error });
  });
  const prototype = typeof declared === "object" && declared !== null ? Object.getPrototypeOf(declared) : undefined;
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error(`Module registry ${filename} must default-export an object of module loaders.`);
  }

  const registry = new Map(builtinModules);
  for (const [alias, load] of Object.entries(declared as Record<string, unknown>)) {
    if (!moduleAliasPattern.test(alias) || typeof load !== "function") {
      throw new Error(`Module registry ${filename}: expected a snake_case alias and a loader function for "${alias}".`);
    }
    if (registry.has(alias)) {
      throw new Error(`Module registry ${filename}: alias "${alias}" is reserved for a built-in module.`);
    }
    registry.set(alias, load as ModuleLoader);
  }
  return registry;
}

/** Split a call reference that has passed config validation. */
export function splitModuleCall(call: string): [alias: string, exportName: string] {
  const separator = call.indexOf(".");
  return [call.slice(0, separator), call.slice(separator + 1)];
}
