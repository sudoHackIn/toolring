import { parseDocument } from "yaml";
import { z } from "zod";

export const argumentPattern = z.union([
  z.string(),
  z.object({ oneOf: z.array(z.string()).nonempty() }).strict(),
  z.object({ startsWith: z.string().min(1) }).strict(),
  z.object({ jsonPatch: z.object({
    paths: z.array(z.string().regex(/^(?:\/(?:[^~/]|~[01])*)+$/, "expected an exact JSON Pointer")).nonempty(),
  }).strict() }).strict(),
]);
export type ArgumentPattern = z.infer<typeof argumentPattern>;

function quoted(value: string) {
  return JSON.stringify(value.length > 120 ? value.slice(0, 120) + "…" : value);
}

/** Undefined means the value matched. Use the same comparison for enforcement and explanations. */
export function argumentMismatch(pattern: ArgumentPattern, actual: string): string | undefined {
  if (typeof pattern === "string") return pattern === actual ? undefined : `expected ${quoted(pattern)}, got ${quoted(actual)}`;
  if ("startsWith" in pattern) return actual.startsWith(pattern.startsWith) ? undefined
    : `expected prefix ${quoted(pattern.startsWith)}, got ${quoted(actual)}`;
  if ("oneOf" in pattern) return pattern.oneOf.includes(actual) ? undefined
    : `expected one of ${pattern.oneOf.map(quoted).join(", ")}, got ${quoted(actual)}`;
  try {
    const patch: unknown = JSON.parse(actual);
    if (!Array.isArray(patch) || !patch.length) return "expected a nonempty JSON Patch array";
    // JSON.parse alone collapses duplicate members. kubectl also accepts YAML.
    if (parseDocument(actual, { schema: "json", uniqueKeys: true }).errors.length) return "ambiguous JSON Patch or duplicate keys";
    for (const [i, op] of patch.entries()) {
      if (!op || typeof op !== "object" || Object.keys(op).length !== 3 || op.op !== "replace"
        || typeof op.path !== "string" || !(typeof op.value === "string" || typeof op.value === "boolean" || Number.isFinite(op.value))) {
        return `patch operation ${i + 1} must contain op=replace, path and a scalar value`;
      }
      if (!pattern.jsonPatch.paths.includes(op.path)) return `patch path ${quoted(op.path)} is outside the allowed paths`;
    }
  } catch {
    return "invalid JSON Patch";
  }
}

export const flagName = z.string().regex(/^(?:-[a-zA-Z0-9]|--[a-zA-Z0-9][a-zA-Z0-9-]*)$/, "expected a short or long flag name");
export const optionRequirement = z.object({
  option: z.array(flagName).nonempty(),
  equals: z.string(),
}).strict();

export function guardMismatch(
  guard: { subcommand?: string; require: z.infer<typeof optionRequirement> },
  argv: string[], pending: ReadonlySet<number>,
): string | undefined {
  if (guard.subcommand && argv[0] !== guard.subcommand) {
    // With leading options of unknown arity, any later word could be the subcommand.
    // Dynamic words are checked again at dispatch.
    if (!argv[0]?.startsWith("-") || !argv.includes(guard.subcommand)) return;
  }
  const { option, equals } = guard.require;
  const short = option.filter(name => name.length === 2);
  let found = false;
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i];
    if (word === "--") break;
    const separator = word.indexOf("=");
    const name = separator < 0 ? word : word.slice(0, separator);
    if (!option.includes(name)) {
      if (/^-[^-].+/.test(name) && short.some(alias => name.slice(1).includes(alias[1]))) {
        return `ambiguous short option ${quoted(word)}; spell out ${option.join("/")}`;
      }
      continue;
    }
    if (found) return `repeated option ${option.join("/")}`;
    found = true;
    const value = separator < 0 ? argv[++i] : word.slice(separator + 1);
    if (separator < 0 && pending.has(i)) continue;
    if (value === undefined || (separator < 0 && value.startsWith("-"))) return `missing value for ${name}`;
    if (value !== equals) return `${name}: expected ${quoted(equals)}, got ${quoted(value)}`;
  }
  if (!found) return `missing required option ${option.join("/")}`;
}

const flagBase = z.object({
  names: z.array(flagName).nonempty(),
  required: z.boolean().default(false),
});
const flag = z.union([
  flagBase.extend({ value: argumentPattern }).strict(),
  flagBase.extend({ type: z.literal("switch") }).strict(),
]);

export const commandWords = z.string().regex(/^[^=\s-][^=\s]*(?: [^=\s-][^=\s]*)*$/, "expected space-separated literal words");
const flags = z.array(flag).default([]);
const operationMatch = z.object({
  subcommand: commandWords,
  target: commandWords.or(z.object({ oneOf: z.array(commandWords).nonempty() }).strict()).optional(),
  assignments: z.record(z.string().regex(/^[^=\s-][^=\s]*$/).refine(name => name !== "__proto__"), argumentPattern).optional(),
  flags,
}).strict();

export const commandMatch = z.union([
  operationMatch,
  z.object({ positionals: z.array(argumentPattern), flags }).strict(),
]).superRefine(({ flags }, ctx) => {
  const aliases = new Set<string>();
  for (const [i, flag] of flags.entries()) {
    for (const name of flag.names) {
      if (aliases.has(name)) ctx.addIssue({ code: "custom", path: ["flags", i, "names"], message: `Duplicate flag name: ${name}` });
      aliases.add(name);
    }
  }
});

type Operand = { value: string; pending: boolean };

function operationMismatch(match: z.infer<typeof operationMatch>, operands: Operand[]): string | undefined {
  const operation = match.subcommand.split(" ");
  const targets = typeof match.target === "string" ? [match.target] : match.target?.oneOf ?? [""];
  const assignments = match.assignments ?? {};
  const keys = Object.keys(assignments);
  const knownAt = (i: number, word: string) => operands[i]?.pending || operands[i]?.value === word;
  if (!operation.every((word, i) => knownAt(i, word))) return `expected subcommand ${quoted(match.subcommand)}`;

  // Never join argv: one quoted argument containing a space is not two CLI words.
  for (const target of targets) {
    const words = target ? target.split(" ") : [];
    const start = operation.length + words.length;
    if (operands.length !== start + keys.length || !words.every((word, i) => knownAt(operation.length + i, word))) continue;
    const seen = new Set<string>();
    for (const operand of operands.slice(start)) {
      if (operand.pending) continue; // Each slot is checked again after binding.
      const equals = operand.value.indexOf("=");
      const name = operand.value.slice(0, equals);
      if (equals < 1 || !Object.hasOwn(assignments, name)) return `unexpected assignment ${quoted(operand.value)}`;
      if (seen.has(name)) return `repeated assignment ${quoted(name)}`;
      seen.add(name);
      const issue = argumentMismatch(assignments[name], operand.value.slice(equals + 1));
      if (issue) return `${name}: ${issue}`;
    }
    return;
  }
  return `expected target ${targets.map(quoted).join(" or ")} with ${keys.length} assignment(s)`;
}

export function commandMismatch(
  match: z.infer<typeof commandMatch>, argv: string[], pending: ReadonlySet<number>,
  commonOptions: z.infer<typeof optionRequirement>[] = [],
): string | undefined {
  const byName = new Map(match.flags.flatMap(f => f.names.map(name => [name, f] as const)));
  if ("subcommand" in match) {
    for (const { option, equals } of commonOptions) {
      const global = { names: option, value: equals, required: true };
      for (const alias of option) {
        if (byName.has(alias)) return `overlapping flag definitions for ${alias}`;
        byName.set(alias, global);
      }
    }
  }
  const operands: Operand[] = [];
  const seen = new Set<z.infer<typeof flag>>();
  let positional = 0;
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i];
    if (!word.startsWith("-") || word === "-") {
      if ("subcommand" in match) {
        operands.push({ value: word, pending: pending.has(i) });
        continue;
      }
      const expected = match.positionals[positional++];
      if (expected === undefined) return `unexpected positional argument ${positional}`;
      const issue = pending.has(i) ? undefined : argumentMismatch(expected, word);
      if (issue) return `positional argument ${positional}: ${issue}`;
      continue;
    }
    const equals = word.indexOf("=");
    const name = equals < 0 ? word : word.slice(0, equals);
    const option = byName.get(name);
    if (!option) return `unknown flag ${quoted(name)}`;
    if (seen.has(option)) return `repeated flag ${quoted(name)}`;
    seen.add(option);
    if ("type" in option) {
      if (equals >= 0) return `switch ${name} takes no value`;
      continue;
    }
    let value: string;
    if (equals < 0) {
      value = argv[++i];
      if (value === undefined || value.startsWith("-")) return `missing value for ${name}`;
    } else {
      value = word.slice(equals + 1);
    }
    const issue = pending.has(i) ? undefined : argumentMismatch(option.value, value);
    if (issue) return `${name}: ${issue}`;
  }
  if ("positionals" in match && positional !== match.positionals.length) return `expected ${match.positionals.length} positional arguments, got ${positional}`;
  const missing = match.flags.find(f => f.required && !seen.has(f));
  if (missing) return `missing required flag ${missing.names.join("/")}`;
  if ("subcommand" in match) return operationMismatch(match, operands);
}
