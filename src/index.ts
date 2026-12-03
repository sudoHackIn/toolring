#!/usr/bin/env node
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { Console } from "node:console";
import path from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { prefixedName, parseConfig, policyModuleWarnings, ConfigError } from "./config.js";
import { buildInputSchema } from "./schema.js";
import { packageVersion, runStdio } from "./server.js";
import { callConfiguredTool, streamToStdout } from "./call.js";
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
      console.error(`toolring: invalid config in ${path}: ${e.message}`);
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
  toolring [-f <file>] serve [--dry-run]     Start an MCP server on stdio
  toolring [-f <file>] validate              Validate a config file
  toolring [-f <file>] inspect               Show the tools that would be exposed
  toolring [-f <file>] call <tool> [name=value ...] [--dry-run]
      Run a published tool or an enabled module.function with allow-unpublished-tools: true.
      Pass name=value arguments or one quoted JSON object. Use --connection <alias> for a direct module call.
      Example: toolring -f examples/node.yaml call status service=api details=true
      -f <file>   use this file instead of $TOOLRING_CONFIG or the nearest toolring.yaml
                  (search from the current directory up to the Git root, inclusive)
      A positional config file immediately after the command is also supported.
      --dry-run   show what each tool call would run, never execute
      --registry <path>   load an external module registry for any of these commands
`);
  process.exit(error ? 2 : 0);
}

function discoverConfig(bareServer: boolean): string {
  const env = process.env.TOOLRING_CONFIG || process.env.CONFIG2MCP_CONFIG;
  if (env) return env;

  const cwd = process.cwd();
  if (lstatSync("toolring.yaml", { throwIfNoEntry: false })) return "toolring.yaml";

  // A .git file marks a worktree or submodule just as a .git directory marks a checkout.
  let root = cwd;
  while (!lstatSync(path.join(root, ".git"), { throwIfNoEntry: false })) {
    const parent = path.dirname(root);
    if (parent === root) {
      root = cwd; // Outside Git, only the invocation directory is in scope.
      break;
    }
    root = parent;
  }
  for (let dir = cwd; dir !== root;) {
    dir = path.dirname(dir);
    const candidate = path.join(dir, "toolring.yaml");
    if (lstatSync(candidate, { throwIfNoEntry: false })) return candidate;
  }

  if (bareServer) {
    for (const name of ["tools.yaml", "tools.yml", "toolring.yml", "config2mcp.yaml", "config2mcp.yml"]) {
      if (lstatSync(name, { throwIfNoEntry: false })) return name;
    }
    return fileURLToPath(new URL("./default-tools.yaml", import.meta.url));
  }
  throw new Error("No toolring.yaml found. Pass -f <file> or set TOOLRING_CONFIG.");
}

function parseArguments(argv: string[]) {
  const args = argv.values();
  const positional: string[] = [];
  let registryPath: string | undefined;
  let connection: string | undefined;
  let configPath: string | undefined;
  let dryRun = false;
  for (const arg of args) {
    if (arg === "-f") {
      if (configPath !== undefined) usage("-f can be specified only once.");
      configPath = args.next().value;
      if (!configPath || configPath.startsWith("-")) usage("-f requires a file path.");
    } else if (arg === "--registry" || arg.startsWith("--registry=")) {
      if (registryPath !== undefined) usage("--registry can be specified only once.");
      registryPath = arg === "--registry" ? args.next().value : arg.slice("--registry=".length);
      if (!registryPath || registryPath.startsWith("-")) usage("--registry requires a file path.");
    } else if (arg === "--connection" || arg.startsWith("--connection=")) {
      if (connection !== undefined) usage("--connection can be specified only once.");
      connection = arg === "--connection" ? args.next().value : arg.slice("--connection=".length);
      if (!connection || connection.startsWith("-")) usage("--connection requires a connection alias.");
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--help" || arg === "-h") {
      usage();
    } else if (arg.startsWith("-")) {
      usage(`Unknown option "${arg}".`);
    } else {
      positional.push(arg);
    }
  }
  const [cmd, ...rest] = positional;
  if (cmd && !["serve", "validate", "inspect", "call"].includes(cmd)) usage(`Unknown command "${cmd}".`);
  // In the legacy "call <file> <tool>" form the second operand is a tool
  // name. In "call <tool> [input]" it is absent, name=value, or a JSON object.
  const second = rest[1];
  const positionalFile = cmd === "call"
    ? second !== undefined && !second.includes("=") && !second.trimStart().startsWith("{")
    : rest.length > 0;
  if (positionalFile) {
    if (configPath !== undefined) usage("Specify the config file only once.");
    configPath = rest.shift();
  }
  if (cmd === "call") {
    if (!rest[0]) usage("call requires a tool name.");
  } else if (rest.length) {
    usage(`${cmd} accepts at most one config file.`);
  }
  if (connection !== undefined && cmd !== "call") usage("--connection is only available for call.");
  return { cmd, configPath, rest, dryRun, registryPath, connection };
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
  const { cmd, configPath: explicitPath, rest, dryRun, registryPath, connection } = parseArguments(argv);
  const configPath = explicitPath ?? discoverConfig(!cmd);
  const registry = registryPath ? await withConsoleOnStderr(() => loadModuleRegistry(registryPath)) : builtinModules;

  // With no subcommand, start an MCP server on stdio.
  switch (cmd ?? "serve") {
    case "call": {
      const cfg = readConfig(configPath, registry);
      const [name, ...tokens] = rest;
      globalThis.console = new Console(process.stderr);
      const result = await callConfiguredTool(cfg, name, tokens, {
        configPath, env: cfg.env, dryRun, registry, connection, stream: streamToStdout,
      });
      if (result.content.length) {
        const output = result.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
        const stream = result.isError ? process.stderr : process.stdout;
        await new Promise<void>(resolve => stream.write(output.endsWith("\n") ? output : output + "\n", () => resolve()));
      }
      // Stdout writes have completed. Flush module diagnostics before exiting even if a pool is still open.
      await new Promise<void>(resolve => process.stderr.write("", () => resolve()));
      process.exit(result.isError ? 1 : 0);
    }
    case "serve": {
      const cfg = readConfig(configPath, registry);
      if (!cmd) console.error(`toolring: serving from ${configPath}`);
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
      for (const warning of policyModuleWarnings(cfg, registry)) console.error(`toolring: warning: ${warning}`);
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
  }
}

main().catch(e => {
  console.error("toolring:", e instanceof Error ? e.message : e);
  process.exit(1);
});
