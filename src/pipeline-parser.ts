import { stageNamePattern } from "./config.js";

export const stdinMarker = "@stdin";

export type WordPart = string | { stages: PipelineStage[]; source: string; quoted: boolean };

export interface PipelineStage {
  command: string;
  argv: string[];
  stdinArgs?: number[];
  substitutions?: Map<number, WordPart[]>;
}

/** Substitute explicit scalar arguments during parsing so policy and dispatch share the same argv. */
export function parsePipeline(script: string, vars: Readonly<Record<string, string>> = {}): PipelineStage[] {
  if (script.includes("\0")) throw new Error("NUL is invalid in an argument.");
  const reference = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/y;
  let expandedLength = script.length;
  let stageCount = 0;
  let i = 0;

  function countStage() {
    if (++stageCount > 32) throw new Error("Pipeline exceeds 32 stages including command substitutions.");
  }

  function parseGroup(nested: boolean): PipelineStage[] {
    const stages: PipelineStage[] = [];
    let words: string[] = [];
    let stdinArgs: number[] = [];
    let bare = true;
    let word = "";
    let inWord = false;
    let quote = "";
    let parts: WordPart[] = [];
    let optionPrefix = "";
    let substitutions = new Map<number, WordPart[]>();
    const finishWord = () => {
      if (inWord) {
        if (bare && word === stdinMarker) {
          if (!words.length || !stages.length) throw new Error("@stdin requires a previous stage and an argument position.");
          stdinArgs.push(words.length - 1);
        }
        if (parts.length) {
          parts.push(word);
          substitutions.set(words.length - 1, parts);
          word = optionPrefix + stdinMarker;
          parts = [];
        }
        words.push(word);
      }
      word = "";
      bare = true;
      inWord = false;
    };
    const finishStage = () => {
      finishWord();
      const [command, ...argv] = words;
      if (!command) throw new Error(`Empty command at stage ${stages.length + 1}.`);
      if (!stageNamePattern.test(command)) throw new Error(`Expected a bare command name at stage ${stages.length + 1}.`);
      stages.push({ command, argv, ...(stdinArgs.length > 0 && { stdinArgs }), ...(substitutions.size > 0 && { substitutions }) });
      substitutions = new Map();
      words = [];
      stdinArgs = [];
    };

    countStage();
    for (; i < script.length; i++) {
      const ch = script[i];
      if (ch === "\\" && quote !== "'") {
        const next = script[++i];
        if (next === undefined) throw new Error("Trailing backslash in pipeline.");
        if (next === "\n") continue;
        bare = false;
        if (quote === '"' && !['"', "\\", "$", "`"].includes(next)) word += "\\";
        word += next;
      } else if (ch === "$" && quote !== "'") {
        bare = false;
        if (!words.length) throw new Error("Pipeline command names must be literal.");
        if (script[i + 1] === "(") {
          if (!parts.length) {
            // Keep the name of an attached option available for normalization and policy checks.
            optionPrefix = /^--?[A-Za-z][\w-]*=/.exec(word)?.[0] ?? "";
            word = word.slice(optionPrefix.length);
          }
          const start = i;
          i += 2;
          const stages = parseGroup(true);
          parts.push(word, { stages, source: script.slice(start, i + 1), quoted: quote === '"' });
          word = "";
          inWord = true;
          continue;
        }
        reference.lastIndex = i;
        const match = reference.exec(script);
        if (!match) throw new Error("Expected a variable reference $NAME or ${NAME}.");
        const name = match[1] ?? match[2];
        if (!Object.hasOwn(vars, name)) throw new Error(`Undefined pipeline variable "${name}".`);
        const value = vars[name];
        if (value.includes("\0")) throw new Error("NUL is invalid in an argument.");
        if (!quote && (!value || /[\s*?\[]/.test(value))) {
          throw new Error(`Double-quote $${name} to pass its value as a single argument.`);
        }
        expandedLength += value.length - match[0].length;
        if (expandedLength > 64_000) throw new Error("Expanded pipeline exceeds 64000 characters.");
        word += value;
        i = reference.lastIndex - 1;
      } else if (quote) {
        if (ch === quote) quote = "";
        else if (quote === '"' && ch === "`") throw new Error("Use $(...) for command substitution.");
        else word += ch;
      } else if (ch === "'" || ch === '"') {
        bare = false;
        quote = ch;
      } else if (ch === ")" && nested) {
        finishStage();
        return stages;
      } else if (ch === "|") {
        countStage();
        finishStage();
        continue;
      } else if (ch === " " || ch === "\t") {
        finishWord();
        continue;
      } else if (";&<>\n\r()`$*?[]{}~#!".includes(ch)) {
        throw new Error(`Unsupported shell syntax ${JSON.stringify(ch)} at character ${i + 1}. Quote literal arguments.`);
      } else {
        word += ch;
      }
      inWord = true;
    }
    if (quote) throw new Error("Unterminated quote in pipeline.");
    if (nested) throw new Error("Unterminated command substitution.");
    finishStage();
    return stages;
  }
  return parseGroup(false);
}
