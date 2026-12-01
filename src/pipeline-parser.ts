import { stageNamePattern } from "./config.js";

export const stdinMarker = "@stdin";

export interface PipelineStage {
  command: string;
  argv: string[];
  stdinArgs?: number[];
}

/** Substitute explicit scalar arguments during parsing so policy and dispatch share the same argv. */
export function parsePipeline(script: string, vars: Readonly<Record<string, string>> = {}): PipelineStage[] {
  const stages: PipelineStage[] = [];
  let words: string[] = [];
  let stdinArgs: number[] = [];
  let bare = true;
  let word = "";
  let inWord = false;
  let quote = "";
  const reference = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/y;
  let expandedLength = script.length;
  const finishWord = () => {
    if (inWord) {
      if (bare && word === stdinMarker) {
        if (!words.length || !stages.length) throw new Error("@stdin requires a previous stage and an argument position.");
        stdinArgs.push(words.length - 1);
      }
      words.push(word);
    }
    word = "";
    bare = true;
    inWord = false;
  };
  const finishStage = () => {
    if (stages.length === 32) throw new Error("Pipeline exceeds 32 stages.");
    finishWord();
    const [command, ...argv] = words;
    if (!command) throw new Error(`Empty command at stage ${stages.length + 1}.`);
    if (!stageNamePattern.test(command)) throw new Error(`Expected a bare command name at stage ${stages.length + 1}.`);
    stages.push(stdinArgs.length ? { command, argv, stdinArgs } : { command, argv });
    words = [];
    stdinArgs = [];
  };

  if (script.includes("\0")) throw new Error("NUL is invalid in an argument.");
  for (let i = 0; i < script.length; i++) {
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
      else if (quote === '"' && ch === "`") throw new Error("Command substitution is unsupported.");
      else word += ch;
    } else if (ch === "'" || ch === '"') {
      bare = false;
      quote = ch;
    } else if (ch === "|") {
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
  finishStage();
  return stages;
}
