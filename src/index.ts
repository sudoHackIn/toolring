#!/usr/bin/env node
/**
 * toolring — publish CLI commands and Node.js handlers as MCP tools.
 *
 * Usage:
 *   toolring serve <config.yaml> [--dry-run]   start MCP server (--dry-run: no execution)
 *   toolring validate <config.yaml>   check a config file
 *   toolring inspect <config.yaml>    print the tools that would be exposed
 *   toolring call <config.yaml> <tool> [name=value ...]   run a tool once
 */
import { readdirSync, readFileSync } from "node:fs";
import { Console } from "node:console";
import path from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { prefixedName, parseConfig, ConfigError } from "./config.js";
import { buildInputSchema } from "./schema.js";
import { packageVersion, runStdio } from "./server.js";
import { callConfiguredTool } from "./call.js";
import { builtinModules, loadModuleRegistry, type ModuleRegistry } from "./modules.js";
import { prepareConnections } from "./connections.js";

function readConfig(path: string, registry: ModuleRegistry) {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`toolring: cannot read ${path}: ${msg}`);
    process.exit(1);
  }
  try {
    return parseConfig(raw, registry);
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error(`toolring: ${e.message}`);
      process.exit(1);
    }
    throw e;
  }
}

function usage(error?: string): never {
  if (error) console.error(`toolring: ${error}`);
  const stream = error ? process.stderr : process.stdout;
  stream.write(`Usage:
  toolring --version                       Print the installed package version
  toolring skill [name]                    Print SKILL.md (default: toolring)
  toolring skills [name]                   List project skills or print a named SKILL.md
  toolring serve <config.yaml> [--dry-run]   Start an MCP server on stdio
      --dry-run   show what each tool call would run, never execute
  toolring validate <config.yaml>            Validate a config file
  toolring inspect <config.yaml>             Show the tools that would be exposed
  toolring call <config.yaml> <tool> [name=value ...] [--dry-run]
      Run a tool by its published name. You can also pass one quoted JSON object.
      Example: toolring call examples/node.yaml status service=api details=true
      --registry <path>   load an external module registry for any of these commands
`);
  process.exit(error ? 2 : 0);
}

/** Candidates checked when running as a server with no explicit config. */
function autoDiscoverConfig(registry: ModuleRegistry): { path: string | null; config: ReturnType<typeof parseConfig> } {
  const env = process.env.TOOLRING_CONFIG || process.env.CONFIG2MCP_CONFIG;
  const builtin = path.join(path.dirname(fileURLToPath(import.meta.url)), "default-tools.yaml");
  const candidates = [
    ...(env ? [env] : []),
    "tools.yaml",
    "tools.yml",
    "toolring.yaml",
    "toolring.yml",
    "config2mcp.yaml",
    "config2mcp.yml",
    builtin,
  ];
  for (const p of candidates) {
    try {
      return { path: p, config: parseConfig(readFileSync(p, "utf8"), registry) };
    } catch (e) {
      if (e instanceof ConfigError) {
        // a candidate exists but is invalid — surface the error loudly
        console.error(`toolring: invalid config in ${p}: ${e.message}`);
        process.exit(1);
      }
      // missing file — try next candidate
    }
  }
  return { path: null, config: parseConfig("tools: []", registry) };
}

function parseArguments(argv: string[]) {
  const args = argv.values();
  const positional: string[] = [];
  let registryPath: string | undefined;
  let unknownOption: string | undefined;
  let dryRun = false;
  for (const arg of args) {
    if (arg === "--registry" || arg.startsWith("--registry=")) {
      if (registryPath !== undefined) usage("--registry can be specified only once.");
      registryPath = arg === "--registry" ? args.next().value : arg.slice("--registry=".length);
      if (!registryPath || registryPath.startsWith("--")) usage("--registry requires a file path.");
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--help" || arg === "-h") {
      usage();
    } else if (arg.startsWith("--")) {
      unknownOption ??= arg;
    } else {
      positional.push(arg);
    }
  }
  const [cmd, configPath, ...rest] = positional;
  if (cmd === "call") {
    if (unknownOption) usage(`Unknown option "${unknownOption}".`);
    if (!configPath || !rest[0]) usage("call requires a config file and a tool name.");
  }
  return { cmd, configPath, rest, dryRun, registryPath };
}

async function withConsoleOnStderr<T>(run: () => Promise<T>): Promise<T> {
  // Keep module startup logs out of CLI output and MCP stdout.
  const cliConsole = globalThis.console;
  globalThis.console = new Console(process.stderr);
  try {
    return await run();
  } finally {
    globalThis.console = cliConsole;
  }
}

async function readValidatedConfig(configPath: string, registry: ModuleRegistry) {
  const cfg = readConfig(configPath, registry);
  await withConsoleOnStderr(() => prepareConnections(cfg, { configPath, registry }));
  return cfg;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.length === 1 && argv[0] === "--version") {
    process.stdout.write(packageVersion + "\n");
    return;
  }
  if (argv[0] === "skill" || argv[0] === "skills") {
    const [command, requestedName, ...extra] = argv;
    const name = requestedName ?? (command === "skill" ? "toolring" : undefined);
    if (name === "--help" || name === "-h") usage();
    if (extra.length) usage(`${command} accepts at most one skill name.`);
    const directory = new URL("../skills/", import.meta.url);
    const names = readdirSync(directory, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name).sort();
    if (name === undefined) {
      for (const available of names) console.log(available);
      return;
    }
    if (!names.includes(name)) usage(`Unknown skill "${name}". Run toolring skills to list names.`);
    process.stdout.write(readFileSync(new URL(`${name}/SKILL.md`, directory)));
    return;
  }
  const { cmd, configPath, rest, dryRun, registryPath } = parseArguments(argv);
  const registry = registryPath ? await withConsoleOnStderr(() => loadModuleRegistry(registryPath)) : builtinModules;

  // No subcommand: run as a server (MCP convention — e.g. `npx @sudohackin/toolring-mcp` or
  // being spawned directly by a proxy/orchestrator like Glama's mcp-proxy).
  // Config is auto-discovered; with no config found we serve zero tools and
  // explain how to add some, instead of exiting.
  if (!cmd) {
    const { path, config } = autoDiscoverConfig(registry);
    if (!path) {
      console.error(
        "toolring: no config found (looked at $TOOLRING_CONFIG, ./tools.yaml, ./toolring.yaml); " +
        "falling back to the built-in safe default (read-only file tools). " +
        "Pass a config file or set TOOLRING_CONFIG to customize.",
      );
    } else {
      console.error(`toolring: serving from ${path}`);
    }
    await runStdio(config, { configPath: path ?? undefined, env: config.env, dryRun, registry, registryPath });
    return;
  }


  switch (cmd) {
    case "call": {
      const cfg = readConfig(configPath, registry);
      const [name, ...tokens] = rest;
      globalThis.console = new Console(process.stderr);
      const result = await callConfiguredTool(cfg, name, tokens, { configPath, env: cfg.env, dryRun, registry });
      const output = result.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
      const stream = result.isError ? process.stderr : process.stdout;
      stream.write(output.endsWith("\n") ? output : output + "\n");
      // A module can keep a pool or timer open. Flush both streams before ending this one-shot invocation.
      await Promise.all([process.stdout, process.stderr].map(stream =>
        new Promise<void>(resolve => stream.write("", () => resolve())),
      ));
      process.exit(result.isError ? 1 : 0);
    }
    case "serve": {
      const cfg = readConfig(configPath, registry);
      if (dryRun) {
        console.error("toolring: --dry-run enabled — tool calls will show what would run.");
      }
      await runStdio(cfg, { configPath, env: cfg.env, dryRun, registry, registryPath });
      return;
    }
    case "validate": {
      const cfg = await readValidatedConfig(configPath, registry);
      console.log(`✓ valid — ${cfg.tools.length} tool(s)`);
      return;
    }
    case "inspect": {
      const cfg = await readValidatedConfig(configPath, registry);
      for (const t of cfg.tools) {
        const name = prefixedName(cfg, t);
        let target: string;
        if (t.command !== undefined) target = `${t.command} ${t.args.join(" ")}`;
        else if (t.handler !== undefined) target = `Node.js handler ${t.handler}`;
        else if (t.steps !== undefined) {
          target = ["Node.js sequence", ...t.steps.map(({ call, connection }, index) =>
            `    ${index + 1}. ${call}${connection ? ` using connection ${connection}` : ""}`)].join("\n");
        } else {
          target = `Node.js module function ${t.call}${t.connection ? ` using connection ${t.connection}` : ""}`;
        }
        console.log(`${name}  →  ${target}`);
        const schema = buildInputSchema(t);
        for (const [pname, prop] of Object.entries(schema.properties)) {
          const req = schema.required.includes(pname) ? "required" : "optional";
          const type = prop.type === "array" ? "string[]" : prop.type;
          const en = prop.enum ? ` enum={${prop.enum.join(",")}}` : "";
          console.log(`    ${pname}: ${type} (${req})${en}`);
        }
      }
      return;
    }
    default:
      usage(`Unknown command "${cmd}".`);
  }
}

main().catch(e => {
  console.error("toolring:", e instanceof Error ? e.message : e);
  process.exit(1);
});
