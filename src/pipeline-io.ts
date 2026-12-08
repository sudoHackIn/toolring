import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ToolSpec } from "./config.js";

interface Field {
  alias?: string;
  path: string;
  keys: string[];
}

function parseField(value: string): Field {
  // A bare identifier selects a top-level key. A slash path uses JSON Pointer tokens.
  const named = /^([a-zA-Z_][a-zA-Z0-9_]*)=(.*)$/s.exec(value);
  const path = named ? named[2] : value;
  let keys: string[];
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(path)) {
    keys = [path];
  } else if (path.startsWith("/") && !/~(?![01])/.test(path)) {
    keys = path.slice(1).split("/").map(key => key.replace(/~1/g, "/").replace(/~0/g, "~"));
  } else {
    throw new Error("--field expects a key, /path/to/key, or alias=/path/to/key.");
  }
  return { alias: named?.[1], path, keys };
}

/** Normalize tool options. External commands keep their literal argv. */
export function parseToolTokens(spec: Pick<ToolSpec, "name"> & Partial<Pick<ToolSpec, "params">>, tokens: string[], markers: readonly number[] = [], mode: "pipeline" | "cli" = "pipeline") {
  const argv: string[] = [];
  const fields: Field[] = [];
  const stdinArgs: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    let token = tokens[i];
    if (mode === "cli" && /^[a-z][a-zA-Z0-9_]*=/.test(token)) token = "--" + token;
    if (/^-[A-Za-z](?:=|$)/.test(token)) {
      const alias = token.slice(0, 2);
      const param = spec.params?.find(p => p.aliases?.includes(alias));
      if (!param) throw new Error(`Unknown option "${alias}" for tool "${spec.name}".`);
      token = "--" + param.name + token.slice(2);
    }
    if (!token.startsWith("--")) {
      if (!token.trimStart().startsWith("{")) {
        throw new Error(`Expected --name VALUE, --name=VALUE, or one quoted JSON object for "${spec.name}".`);
      }
      argv.push(token);
      continue;
    }
    const equals = token.indexOf("=");
    const name = token.slice(2, equals < 0 ? undefined : equals);
    const param = spec.params?.find(p => p.name === name);
    const selector = name === "field" && mode === "pipeline";
    if (!selector && (!name || (spec.params && !param))) throw new Error(`Unknown option "--${name}" for tool "${spec.name}".`);
    let value: string;
    if (equals >= 0) value = token.slice(equals + 1);
    else if (param?.type === "boolean" && !selector && (!markers.includes(i + 1) || tokens[i + 1].startsWith("-"))
      && !["true", "false"].includes(tokens[i + 1])) value = "true";
    else {
      value = tokens[++i];
      if (value === undefined || value.startsWith("--") || spec.params?.some(p => p.aliases?.includes(value))) throw new Error(`Missing value for --${name}. Use --${name}=VALUE for a value starting with --.`);
    }
    if (markers.includes(i)) {
      if (selector) throw new Error("--field requires a literal output selector.");
      if (!spec.params && name === "connection") throw new Error("--connection must be supplied before the pipeline runs.");
      stdinArgs.push(argv.length);
    }
    if (selector) fields.push(parseField(value));
    else argv.push(`--${name}=${value}`);
  }
  const args = spec.params ? argv : argv.filter(arg => !arg.startsWith("--connection="));
  if (args.length > 1 && args.some(arg => arg.trimStart().startsWith("{"))) throw new Error("Pass one JSON object or named flags.");
  if (fields.length > 1 && (fields.some(field => !field.alias) || new Set(fields.map(f => f.alias)).size !== fields.length)) {
    throw new Error("Multiple --field selectors require distinct aliases.");
  }
  return { argv, fields, stdinArgs };
}

function readField(value: unknown, field: Field): unknown {
  for (const key of field.keys) {
    if (value === null || typeof value !== "object" || !Object.hasOwn(value, key)
      || (Array.isArray(value) && !/^(0|[1-9][0-9]*)$/.test(key))) {
      throw new Error(`Missing output field "${field.path}".`);
    }
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

export function pipeToolOutput(result: CallToolResult, fields: Field[]): string {
  let value: unknown = result.structuredContent;
  if (value === undefined) {
    const [block] = result.content;
    if (result.content.length !== 1 || block.type !== "text") {
      throw new Error("Piping a tool result requires structuredContent or exactly one text block.");
    }
    if (block.text.endsWith("…[truncated by toolring]")) throw new Error("Cannot pipe a truncated tool result.");
    if (!fields.length) return block.text;
    try { value = JSON.parse(block.text); }
    catch { throw new Error("--field requires structuredContent or one complete JSON text block."); }
  }
  if (!fields.length) return JSON.stringify(value);
  if (fields[0].alias !== undefined) {
    return JSON.stringify(Object.fromEntries(fields.map(field => [field.alias, readField(value, field)])));
  }
  const selected = readField(value, fields[0]);
  return typeof selected === "string" ? selected : JSON.stringify(selected);
}
