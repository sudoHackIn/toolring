import { z } from "zod";
import { commandWords, flagName } from "./argv-policy.js";

const aliases = z.array(flagName).nonempty().refine(names => new Set(names).size === names.length, "duplicate option alias");
const leaf = z.union([
  z.object({ subcommand: commandWords }).strict(),
  z.object({ option: aliases, equals: z.string() }).strict(),
  z.object({ option: aliases, oneOf: z.array(z.string()).nonempty() }).strict(),
]);

type Condition = z.infer<typeof leaf> | { not: Condition } | { anyOf: Condition[] } | { allOf: Condition[] };

export const bashWhen: z.ZodType<Condition> = z.lazy(() => z.union([
  leaf,
  z.object({ not: bashWhen }).strict(),
  z.object({ anyOf: z.array(bashWhen).nonempty() }).strict(),
  z.object({ allOf: z.array(bashWhen).nonempty() }).strict(),
]));

function collectNames(node: Condition, names: Set<string>) {
  if ("option" in node) node.option.forEach(name => names.add(name));
  else if ("not" in node) collectNames(node.not, names);
  else if ("anyOf" in node) node.anyOf.forEach(child => collectNames(child, names));
  else if ("allOf" in node) node.allOf.forEach(child => collectNames(child, names));
}

type Truth = boolean | "pending";
const pendingValue = Symbol("pending");

// Parse all value-taking options mentioned by this command's conditions together,
// so a subcommand predicate never mistakes another rule's option value for a verb.
export function parseWhenArgs(conditions: Condition[], argv: string[], slots: ReadonlySet<number>) {
  const names = new Set<string>();
  for (const condition of conditions) collectNames(condition, names);
  const values = new Map<string, string | typeof pendingValue>();
  const words: string[] = [];
  let tail: "pending" | "ambiguous" | undefined;
  let unknownOptions = false;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (slots.has(i) && !token.startsWith("-")) {
      // A standalone dynamic word could become a flag or '--', changing the suffix.
      tail ??= "pending";
      unknownOptions = true;
      break;
    }
    if (token === "--") {
      if (i + 1 < argv.length) tail ??= "ambiguous";
      break;
    }
    if (!token.startsWith("-") || token === "-") {
      if (!tail) words.push(token);
      continue;
    }
    const equals = token.indexOf("=");
    const name = equals < 0 ? token : token.slice(0, equals);
    if (!names.has(name)) {
      if (/^-[^-].+/.test(name) && [...name.slice(1)].some(ch => names.has("-" + ch))) {
        throw new Error(`ambiguous short option ${name}`);
      }
      if (equals < 0) {
        tail ??= "ambiguous";
        // An unknown option may consume the following token as its value.
        const next = argv[i + 1];
        if (next === "--" || (next !== undefined && names.has(next.split("=", 1)[0]))) {
          throw new Error(`unknown option arity for ${name}`);
        }
      }
      continue;
    }
    if (values.has(name)) throw new Error(`repeated option ${name}`);
    if (equals >= 0) values.set(name, slots.has(i) ? pendingValue : token.slice(equals + 1));
    else {
      const value = argv[++i];
      if (value === undefined || value.startsWith("-")) throw new Error(`missing value for ${name}`);
      values.set(name, slots.has(i) ? pendingValue : value);
    }
  }
  return { values, words, tail, unknownOptions };
}

export function evaluateWhen(node: Condition, args: ReturnType<typeof parseWhenArgs>): Truth {
  if ("option" in node) {
    const found = node.option.filter(name => args.values.has(name));
    if (found.length > 1) throw new Error(`repeated option ${node.option.join("/")}`);
    if (!found.length) return args.unknownOptions ? "pending" : false;
    const value = args.values.get(found[0])!;
    if (value === pendingValue) return "pending";
    return "equals" in node ? value === node.equals : node.oneOf.includes(value);
  }
  if ("subcommand" in node) {
    const expected = node.subcommand.split(" ");
    for (const [i, word] of expected.entries()) {
      if (i === args.words.length) {
        if (args.tail === "ambiguous") throw new Error(`ambiguous subcommand before ${word}`);
        return args.tail === "pending" ? "pending" : false;
      }
      if (args.words[i] !== word) return false;
    }
    return true;
  }
  if ("not" in node) {
    const result = evaluateWhen(node.not, args);
    return result === "pending" ? result : !result;
  }
  // Evaluate every branch: malformed calls remain errors even under not/anyOf.
  const any = "anyOf" in node;
  const results = (any ? node.anyOf : node.allOf).map(child => evaluateWhen(child, args));
  if (results.includes(any)) return any;
  return results.includes("pending") ? "pending" : !any;
}
