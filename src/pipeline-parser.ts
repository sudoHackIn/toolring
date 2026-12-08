import { stageNamePattern } from "./config.js";

export const stdinMarker = "@stdin";

export type WordPart = string | ({ stages: PipelineStage[] } | { variable: string }) & { source: string; quoted: boolean };

export interface PipelineStage {
  command: string;
  argv: string[];
  assignment?: string;
  separatorBefore?: ";";
  stdinArgs?: number[];
  substitutions?: Map<number, WordPart[]>;
}

/** Substitute explicit scalar arguments during parsing so policy and dispatch share the same argv. */
export function parsePipeline(script: string, vars: Readonly<Record<string, string>> = {}): PipelineStage[] {
  if (script.includes("\0")) throw new Error("NUL is invalid in an argument.");
  const reference = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/y;
  const assignmentStart = /([A-Za-z_][A-Za-z0-9_]*)=/y;
  let expandedLength = script.length;
  let stageCount = 0;
  let i = 0;

  function countStage() {
    if (++stageCount > 32) throw new Error("Pipeline exceeds 32 stages including command substitutions.");
  }

  function parseGroup(nested: boolean, known: Map<string, string | undefined>): PipelineStage[] {
    const stages: PipelineStage[] = [];
    let words: string[] = [];
    let stdinArgs: number[] = [];
    let bare = true;
    let word = "";
    let inWord = false;
    let quote = "";
    let afterSemicolon = false;
    let assignment: string | undefined;
    let parts: WordPart[] = [];
    let optionPrefix = "";
    let substitutions = new Map<number, WordPart[]>();
    const finishWord = () => {
      if (inWord) {
        if (bare && word === stdinMarker) {
          if (!words.length || !stages.length || afterSemicolon) throw new Error("@stdin requires a previous stage in the same pipeline and an argument position.");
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
    const finishStage = (pipeFollows = false) => {
      finishWord();
      const [command, ...argv] = words;
      if (!command) throw new Error(`Empty command at stage ${stages.length + 1}.`);
      if (assignment && argv.length !== 1) throw new Error("Use NAME=value as a standalone assignment before a semicolon.");
      if (!assignment && !stageNamePattern.test(command)) throw new Error(`Expected a bare command name at stage ${stages.length + 1}.`);
      if (!pipeFollows && (!stages.length || afterSemicolon)) {
        if (assignment) known.set(assignment, substitutions.size ? undefined : argv[0]);
        if (command === "cd") {
          known.set("PWD", undefined);
          known.set("OLDPWD", undefined);
        }
      }
      stages.push({ command, argv, ...(assignment && { assignment }), ...(afterSemicolon && { separatorBefore: ";" as const }),
        ...(stdinArgs.length > 0 && { stdinArgs }), ...(substitutions.size > 0 && { substitutions }) });
      substitutions = new Map();
      assignment = undefined;
      words = [];
      stdinArgs = [];
    };

    countStage();
    for (; i < script.length; i++) {
      const ch = script[i];
      if (!words.length && !inWord) {
        assignmentStart.lastIndex = i;
        const match = assignmentStart.exec(script);
        if (match) {
          assignment = match[1];
          words.push(match[0]);
          i = assignmentStart.lastIndex - 1;
          inWord = true;
          bare = false;
          continue;
        }
      }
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
        const appendExpansion = (part: Exclude<WordPart, string>) => {
          if (!parts.length) {
            optionPrefix = /^--?[A-Za-z][\w-]*=/.exec(word)?.[0] ?? "";
            word = word.slice(optionPrefix.length);
          }
          parts.push(word, part);
          word = "";
          inWord = true;
        };
        if (script[i + 1] === "(") {
          const start = i;
          i += 2;
          const stages = parseGroup(true, new Map(known));
          appendExpansion({ stages, source: script.slice(start, i + 1), quoted: quote === '"' });
          continue;
        }
        reference.lastIndex = i;
        const match = reference.exec(script);
        if (!match) throw new Error("Expected a variable reference $NAME or ${NAME}.");
        const name = match[1] ?? match[2];
        if (!known.has(name)) throw new Error(`Undefined pipeline variable "${name}".`);
        const value = known.get(name);
        i = reference.lastIndex - 1;
        if (value === undefined) {
          appendExpansion({ variable: name, source: match[0], quoted: quote === '"' });
          continue;
        }
        if (value.includes("\0")) throw new Error("NUL is invalid in an argument.");
        if (!quote && !assignment && (!value || /[\s*?\[]/.test(value))) {
          throw new Error(`Double-quote $${name} to pass its value as a single argument.`);
        }
        expandedLength += value.length - match[0].length;
        if (expandedLength > 64_000) throw new Error("Expanded pipeline exceeds 64000 characters.");
        word += value;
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
      } else if (ch === "|" || ch === ";") {
        finishStage(ch === "|");
        afterSemicolon = ch === ";";
        if (afterSemicolon) {
          while (i + 1 < script.length && " \t\r\n".includes(script[i + 1])) i++;
          if (!nested && i + 1 === script.length) return stages;
          if (nested && script[i + 1] === ")") {
            i++;
            return stages;
          }
        }
        countStage();
        continue;
      } else if (ch === " " || ch === "\t") {
        finishWord();
        continue;
      } else if ("&<>\n\r()`$*?[]{}~#!".includes(ch)) {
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
  return parseGroup(false, new Map<string, string | undefined>([["PWD", process.cwd()], ...Object.entries(vars)]));
}
