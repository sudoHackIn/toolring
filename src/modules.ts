import type { ToolringConfig } from "./config.js";
import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { builtinModules as nodeBuiltins } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { resolve as resolveImport } from "import-meta-resolve";

export type ModuleLoader = () => Promise<Record<string, unknown>>;
export type ModuleRegistry = ReadonlyMap<string, ModuleLoader>;
export const moduleAliasPattern = /^[a-z][a-z0-9_]*$/;

/** Bare .mjs names have always denoted files relative to the profile. */
export function isModulePackage(source: string): boolean {
  return !source.endsWith(".mjs") && /^(?:@[a-z0-9_~-][a-z0-9._~-]*\/)?[a-z0-9_~-][a-z0-9._~-]*$/i.test(source)
    && !nodeBuiltins.includes(source);
}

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

const execFileAsync = promisify(execFile);
let globalNpmRoot: Promise<string> | undefined;

async function readGlobalNpmRoot(): Promise<string> {
  // npm is a .cmd launcher on Windows. Only the fixed npm command goes through cmd.exe.
  const windows = process.platform === "win32";
  const { stdout } = await execFileAsync(windows ? "cmd.exe" : "npm", windows
    ? ["/d", "/c", "npm root -g"] : ["root", "-g"], {
    cwd: path.dirname(process.execPath), windowsHide: true, timeout: 10_000,
  });
  const root = stdout.trim();
  if (!path.isAbsolute(root)) throw new Error("npm root -g did not return an absolute path.");
  return root;
}

async function resolveProfilePackage(source: string, configDir: string): Promise<string> {
  const parent = pathToFileURL(path.join(configDir, "toolring.yaml")).href;
  try {
    return resolveImport(source, parent);
  } catch (error) {
    // A missing entry point in an installed package also has ERR_MODULE_NOT_FOUND.
    // Fall back only if the resolver could not find the requested package itself.
    if (!(error instanceof Error) || (error as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND"
      || !error.message.startsWith(`Cannot find package '${source}' imported from `)) throw error;
  }
  globalNpmRoot ??= readGlobalNpmRoot().catch(error => {
    globalNpmRoot = undefined;
    throw error;
  });
  let root: string;
  try {
    root = await globalNpmRoot;
  } catch (error) {
    throw new Error(`Cannot find package "${source}" from ${configDir}. Could not determine the global npm directory: ${error instanceof Error ? error.message : error}`, { cause: error });
  }
  if (!statSync(path.join(root, source), { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`Cannot find package "${source}" from ${configDir} or in the global npm directory ${root}.`);
  }
  return resolveImport(source, pathToFileURL(path.join(path.dirname(root), "toolring.yaml")).href);
}

type ModuleProfile = Pick<ToolringConfig, "modules" | "enabled-modules" | "mcp-servers">;

export function moduleAvailabilityError(alias: string, cfg: ModuleProfile, registry: ModuleRegistry): string | undefined {
  if (cfg["enabled-modules"] && !cfg["enabled-modules"].includes(alias)) return `module "${alias}" is not enabled in this profile`;
  if (!registry.has(alias) && !Object.hasOwn(cfg.modules ?? {}, alias) && !Object.hasOwn(cfg["mcp-servers"] ?? {}, alias)) return `unknown module alias "${alias}"`;
}

export function resolveModuleLoader(
  alias: string, configDir: string, cfg: ModuleProfile, registry: ModuleRegistry,
): ModuleLoader {
  const problem = moduleAvailabilityError(alias, cfg, registry);
  if (problem) throw new Error(problem);
  if (Object.hasOwn(cfg["mcp-servers"] ?? {}, alias)) throw new Error(`"${alias}" is an MCP server, not a JavaScript module`);
  const registered = registry.get(alias);
  if (registered) return registered;
  const source = cfg.modules![alias];
  if (!isModulePackage(source)) return fileModuleLoader(path.resolve(configDir, source));
  return async () => import(await resolveProfilePackage(source, configDir));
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
