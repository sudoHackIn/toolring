/**
 * toolring — Zod shape generation for MCP tool input schemas.
 *
 * The MCP SDK takes a ZodRawShape (the inside of a z.object) per tool and
 * derives the JSON Schema itself. Descriptions are taken verbatim from the
 * config so authors control the agent-facing docs.
 */
import { z, type ZodTypeAny } from "zod";
import type { ToolSpec } from "./config.js";

export interface ParamZodPair {
  name: string;
  zod: ZodTypeAny;
}

/** Build the ZodRawShape for one tool spec. */
export function buildZodShape(spec: ToolSpec): Record<string, ZodTypeAny> {
  const shape: Record<string, ZodTypeAny> = {};
  for (const p of spec.params) {
    let base: ZodTypeAny;
    if (p.enum && p.type === "string") {
      const values = [...p.enum] as [string, ...string[]];
      base = z.enum(values);
    } else if (p.type === "number") {
      base = z.number();
    } else if (p.type === "boolean") {
      base = z.boolean();
    } else if (p.type === "string[]") {
      base = z.array(z.string()).min(1);
    } else {
      base = z.string();
    }
    const desc = p.description ?? `Parameter ${p.name} of ${spec.command ?? spec.name}.`;
    const described = base.describe(desc);
    if (p.required) {
      shape[p.name] = described;
    } else if (p.default !== undefined && (spec.command === undefined || spec["command-policy"])) {
      shape[p.name] = described.default(p.default);
    } else {
      shape[p.name] = described.optional();
    }
  }
  return shape;
}

/** Build a plain JSON Schema (used by `toolring inspect`). */
interface ScalarSchema {
  type: "string" | "number" | "boolean";
  enum?: string[];
}

interface ArraySchema {
  type: "array";
  items: ScalarSchema;
  minItems: number;
  enum?: never;
}

export type JsonSchemaProperty = (ScalarSchema | ArraySchema) & {
  description?: string;
  default?: string | number | boolean | string[];
};

export interface JsonSchema {
  type: "object";
  properties: Record<string, JsonSchemaProperty>;
  required: string[];
}

export function buildInputSchema(spec: ToolSpec): JsonSchema {
  const properties: Record<string, JsonSchemaProperty> = {};
  const required: string[] = [];
  for (const p of spec.params) {
    const prop: JsonSchemaProperty = p.type === "string[]"
      ? { type: "array", items: { type: "string" }, minItems: 1 }
      : { type: p.type };
    if (p.enum && prop.type === "string") prop.enum = [...p.enum];
    prop.description = p.description ?? `Parameter ${p.name} of ${spec.command ?? spec.name}.`;
    if (p.default !== undefined) prop.default = p.default;
    properties[p.name] = prop;
    if (p.required) required.push(p.name);
  }
  return { type: "object", properties, required };
}

export function parseInput(spec: ToolSpec | undefined, tokens: string[]): unknown {
  if (tokens[0]?.trimStart().startsWith("{")) {
    if (tokens.length !== 1) throw new Error("Pass one JSON object or a list of name=value arguments.");
    try {
      return JSON.parse(tokens[0]);
    } catch {
      throw new Error("Invalid JSON input. Pass the arguments as one quoted JSON object.");
    }
  }

  const values: Record<string, unknown> = Object.create(null);
  for (const token of tokens) {
    const equals = token.indexOf("=");
    if (equals < 1) throw new Error("Expected a name=value argument or one quoted JSON object.");
    const key = token.slice(0, equals);
    const value = token.slice(equals + 1);
    const param = spec?.params.find(p => p.name === key);
    if (spec && !param) throw new Error(`Unknown parameter "${key}" for tool "${spec.name}".`);
    if (Object.hasOwn(values, key)) throw new Error(`Parameter "${key}" was supplied twice.`);
    switch (param?.type ?? "string") {
      case "string[]":
        try {
          values[key] = JSON.parse(value);
        } catch {
          throw new Error(`Parameter "${key}" requires a JSON array of strings.`);
        }
        break;
      case "number": {
        const number = Number(value);
        if (!value.trim() || !Number.isFinite(number)) throw new Error(`Parameter "${key}" requires a finite number.`);
        values[key] = number;
        break;
      }
      case "boolean":
        if (value !== "true" && value !== "false") throw new Error(`Parameter "${key}" requires true or false.`);
        values[key] = value === "true";
        break;
      case "string":
        values[key] = value;
        break;
    }
  }
  return values;
}
