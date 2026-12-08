#!/usr/bin/env node
import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { Console } from "node:console";
import path from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { prefixedName, parseConfig, policyModuleWarnings, ConfigError } from "./config.js";
import { buildInputSchema } from "./schema.js";
import { serveHttp } from "./http-server.js";
import { packageVersion, runStdio } from "./server.js";
import { callConfiguredTool, streamToStdout } from "./call.js";
import { builtinModules, loadModuleRegistry, type ModuleRegistry } from "./modules.js";
import { preparePlanners } from "./command-plan.js";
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
  toolring [-f <file>] serve [--transport stdio|http] [--host <host>] [--port <port>] [--dry-run]
      Start an MCP server on stdio (default) or Streamable HTTP at /mcp (default 127.0.0.1:8080).
      --stateless   Handle each HTTP POST independently, without a session ID.
      --tls-cert <file> --tls-key <file>   Serve HTTPS with a PEM certificate chain and private key.
      --tls-key-passphrase-file <file>   Read the encrypted private key's passphrase from a UTF-8 file.
      --tls-ca <file>   Require client certificates signed by a CA in this PEM bundle.
  toolring [-f <file>] validate              Validate a config file
  toolring [-f <file>] inspect               Show the tools that would be exposed
  toolring [-f <file>] call <tool> [name=value ...] [--dry-run]
      Run a published tool or an enabled module.function with allow-unpublished-tools: true.
      Module commands and allowed external commands accept native arguments. Use -- to pass all following arguments verbatim.
      Published tools accept --name value, declared short aliases, name=value, or one JSON object. Use --connection <alias> for a direct module call.
      Example: toolring -f examples/node.yaml call status service=api details=true
      -f <file>   before the tool name, use this file instead of $TOOLRING_CONFIG or the nearest toolring.yaml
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
  let i = 0;
  const positional: string[] = [];
  let commandArgs: string[] = [];
  let registryPath: string | undefined;
  let connection: string | undefined;
  let configPath: string | undefined;
  const listener = new Map<string, string>();
  let stateless = false;
  let dryRun = false;
  while (i < argv.length) {
    const arg = argv[i++];
    const afterTool = positional[0] === "call" && positional.length >= 2;
    if (arg === "--") {
      commandArgs = argv.slice(i);
      break;
    } else if (arg === "-f" && !afterTool) {
      if (configPath !== undefined) usage("-f can be specified only once.");
      configPath = argv[i++];
      if (!configPath || configPath.startsWith("-")) usage("-f requires a file path.");
    } else if (arg === "--registry" || arg.startsWith("--registry=")) {
      if (registryPath !== undefined) usage("--registry can be specified only once.");
      registryPath = arg === "--registry" ? argv[i++] : arg.slice("--registry=".length);
      if (!registryPath || registryPath.startsWith("-")) usage("--registry requires a file path.");
    } else if (arg === "--connection" || arg.startsWith("--connection=")) {
      if (connection !== undefined) usage("--connection can be specified only once.");
      connection = arg === "--connection" ? argv[i++] : arg.slice("--connection=".length);
      if (!connection || connection.startsWith("-")) usage("--connection requires a connection alias.");
    } else if (!afterTool && arg === "--stateless") {
      stateless = true;
    } else if (!afterTool && /^--(transport|host|port|tls-cert|tls-key|tls-ca|tls-key-passphrase-file)(=|$)/.test(arg)) {
      const [key] = arg.split("=", 1);
      const value = arg === key ? argv[i++] : arg.slice(key.length + 1);
      if (!value || value.startsWith("-") || listener.has(key)) usage(`${key} requires one value.`);
      listener.set(key, value);
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--help" || (arg === "-h" && !afterTool)) {
      usage();
    } else if (arg.startsWith("-") && !afterTool) {
      usage(`Unknown option "${arg}".`);
    } else {
      positional.push(arg);
    }
  }
  const [cmd, ...rest] = positional;
  if (cmd && !["serve", "validate", "inspect", "call"].includes(cmd)) usage(`Unknown command "${cmd}".`);
  // A bare argument after the tool may be a native subcommand, such as kubectl get.
  const [first, second] = rest;
  const positionalFile = cmd === "call"
    ? second !== undefined && !second.startsWith("-") && !second.includes("=") && !second.trimStart().startsWith("{")
      && (/[/\\]|\.(?:ya?ml|json)$/i.test(first) || (configPath === undefined && statSync(first, { throwIfNoEntry: false })?.isFile()))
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
  if (commandArgs.length && cmd !== "call") usage("Command arguments after -- require call.");
  if ((listener.size || stateless) && cmd && cmd !== "serve") usage("Transport options apply only to serve.");
  const transport = listener.get("--transport") ?? "stdio";
  if (transport !== "stdio" && transport !== "http") usage("--transport must be stdio or http.");
  if (stateless && transport !== "http") usage("--stateless requires --transport http.");
  if (transport !== "http" && (listener.has("--port") || listener.has("--host"))) usage("--host and --port require --transport http.");
  const cert = listener.get("--tls-cert");
  const key = listener.get("--tls-key");
  const ca = listener.get("--tls-ca");
  const passphraseFile = listener.get("--tls-key-passphrase-file");
  if (cert || key || ca || passphraseFile) {
    if (transport !== "http") usage("TLS options require --transport http.");
    if (!cert || !key) usage("TLS requires both --tls-cert and --tls-key.");
  }
  const tls = cert && key ? { cert, key, ca, passphraseFile } : undefined;
  const portText = listener.get("--port") ?? "8080";
  if (!/^\d+$/.test(portText) || Number(portText) > 65535) usage("--port must be an integer from 0 to 65535.");
  const host = listener.get("--host") ?? "127.0.0.1";
  return { cmd, transport, stateless, host, port: Number(portText), tls, configPath, rest: [...rest, ...commandArgs], dryRun, registryPath, connection };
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
  const planners = await withConsoleOnStderr(async () => {
    const connections = await prepareConnections(cfg, { configPath, registry });
    return preparePlanners(cfg, { configPath, registry }, connections);
  });
  return { cfg, planners };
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
  const { cmd, configPath: explicitPath, rest, dryRun, registryPath, connection, transport, stateless, host, port, tls } = parseArguments(argv);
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
      if (result.content.length || result.structuredContent !== undefined) {
        const text = result.content.flatMap(block => block.type === "text" ? [block.text] : []);
        const output = text.length && text.length === result.content.length ? text.join("\n")
          : JSON.stringify(result.content.length ? result : result.structuredContent);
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
      const options = { configPath, env: cfg.env, dryRun, registry, registryPath };
      if (transport === "http") {
        const http = await serveHttp(cfg, { ...options, stateless }, host, port, tls);
        console.error(`toolring: listening on ${http.url}`);
        const stop = () => {
          process.off("SIGINT", stop);
          process.off("SIGTERM", stop);
          void http.close().then(() => process.exit(0));
        };
        process.once("SIGTERM", stop);
        process.once("SIGINT", stop);
      } else await runStdio(cfg, options);
      return;
    }
    case "validate": {
      const { cfg } = await readValidatedConfig(configPath, registry);
      console.log(`✓ valid — ${cfg.tools.length} tool(s)`);
      return;
    }
    case "inspect": {
      const { cfg, planners } = await readValidatedConfig(configPath, registry);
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
          const aliases = t.params.find(p => p.name === pname)?.aliases?.join(", ");
          const en = prop.enum ? ` enum={${prop.enum.join(",")}}` : "";
          console.log(`    ${pname}: ${type} (${req})${en}${aliases ? ` aliases=${aliases}` : ""}`);
        }
      }
      for (const [command, owner] of planners.nativeCommands) {
        const binding = owner.connection ? ` using ${owner.connection}` : "";
        console.log(`${command} (native argv)  →  ${owner.module ?? "generic"} parser${binding}`);
      }
      return;
    }
  }
}

main().catch(e => {
  console.error("toolring:", e instanceof Error ? e.message : e);
  process.exit(1);
});
