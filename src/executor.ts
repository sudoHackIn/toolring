/**
 * toolring — safe command execution engine.
 *
 * Commands are spawned directly (never through a shell), so shell injection
 * is structurally impossible: every user value becomes exactly one argv
 * token. Output size and runtime are both bounded.
 */
import { spawn } from "node:child_process";
import { basename } from "node:path";
import { z } from "zod";
import { commandAction } from "./call-policy.js";
import { buildZodShape } from "./schema.js";
import type { CommandToolSpec } from "./config.js";
import type { StreamConsumer } from "./tool-stream.js";

export interface ExecResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  argv: string[];
  durationMs: number;
  /** True when the command was not actually executed (dry run). */
  dryRun?: boolean;
}

/** Hard cap on captured output — protects the agent context window. */
const MAX_OUTPUT_BYTES = 256 * 1024;

/* ------------------------------------------------------------------ */
/* argv construction                                                   */
/* ------------------------------------------------------------------ */

/**
 * Build the final argv from a tool spec and validated parameter values.
 * Pure function — trivially unit-testable, and the single place where
 * agent-controlled data touches the command line.
 */
export function buildArgv(spec: CommandToolSpec, values: Record<string, unknown>): string[] {
  const globalTokens: string[] = [];
  const localTokens: string[] = [];
  const positional: { value: string; order: number }[] = [];

  spec.params.forEach((p, idx) => {
    let v = Object.hasOwn(values, p.name) ? values[p.name] : undefined;
    if (v === undefined) v = p.default;
    if (v === undefined || v === null) {
      return; // omitted optional param → nothing on the command line
    }

    const sink = p.placement === "global" ? globalTokens : localTokens;

    if (p.type === "boolean") {
      if (v === true) {
        sink.push(p.trueFlag ?? p.flag ?? "");
      }
      return;
    }

    const s = String(v);
    if (p.flag && !p.positional) {
      if (p.equalsForm) {
        sink.push(`${p.flag}=${s}`);
      } else {
        sink.push(p.flag, s);
      }
    } else {
      positional.push({ value: s, order: idx });
    }
  });

  positional.sort((a, b) => a.order - b.order);
  return [...globalTokens, ...spec.args, ...localTokens, ...positional.map(x => x.value)];
}

/* ------------------------------------------------------------------ */
/* execution                                                           */
/* ------------------------------------------------------------------ */

export interface RunOptions {
  /** Extra env vars (config-level env block) merged over process.env. */
  env?: Record<string, string>;
  /** Override the cwd from the tool spec. */
  cwd?: string;
  /** Override timeoutMs from the tool spec. */
  timeoutMs?: number;
  /**
   * Print the argv that would run instead of executing it.
   * The result is marked ok=false so the agent sees it is not real output.
   */
  dryRun?: boolean;
  confirmCommand?: (command: string, argv: readonly string[]) => Promise<void>;
  stream?: StreamConsumer;
  signal?: AbortSignal;
}

/**
 * Run a tool spec with the given values. Never throws for command failures —
 * failures are data (non-zero exit, timeout) so the agent can see them.
 */
export async function runTool(
  spec: CommandToolSpec,
  values: Record<string, unknown>,
  opts: RunOptions = {},
): Promise<ExecResult> {
  const policy = spec["command-policy"];
  const input = policy ? z.object(buildZodShape(spec)).strict().parse(values) : values;
  const argv = buildArgv(spec, input);
  if (policy) {
    const action = commandAction(policy, input);
    if (action === "deny") throw new Error(`Command policy denied "${spec.name}" with these arguments.`);
    if (action === "confirm" && !opts.dryRun) {
      if (!opts.confirmCommand) throw new Error("Command policy requires user confirmation.");
      await opts.confirmCommand(spec.command, argv);
    }
  }

  return executeCommand(spec, argv, opts);
}

/** Execute the exact argument vector approved by the planner. */
export async function executeCommand(spec: CommandToolSpec, argv: string[], opts: RunOptions): Promise<ExecResult> {
  if (opts.dryRun) {
    return {
      ok: true,
      exitCode: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      argv,
      durationMs: 0,
      dryRun: true,
    };
  }

  const cwd = opts.cwd ?? spec.cwd;
  const timeoutMs = opts.timeoutMs ?? spec.timeoutMs;
  const env = opts.env ? { ...process.env, ...opts.env } : { ...process.env };

  const started = Date.now();
  let stdout = "";
  let stderr = "";
  let stdoutCut = false;
  let stderrCut = false;
  let timedOut = false;
  let spawnError: string | null = null;
  let exitCode: number | null = null;
  let stoppedByReader = false;
  let streamDone: Promise<void> | undefined;
  let streamError: Error | undefined;

  opts.signal?.throwIfAborted();
  await new Promise<void>(resolve => {
    const grouped = !!opts.stream && process.platform !== "win32";
    let child;
    try {
      child = spawn(spec.command, argv, {
        cwd,
        env,
        detached: grouped,
        shell: false, // security: never a shell
        windowsHide: true,
      });
    } catch (err) {
      spawnError = err instanceof Error ? err.message : String(err);
      resolve();
      return;
    }

    let closed = false;
    const stop = () => {
      if (closed || !child.pid) return false;
      if (!grouped) return child.kill("SIGKILL");
      try {
        return process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        return (error as NodeJS.ErrnoException).code !== "ESRCH" && child.kill("SIGKILL");
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    opts.signal?.addEventListener("abort", stop, { once: true });
    if (opts.stream) {
      const stream = opts.stream;
      child.stdin.end();
      streamDone = Promise.resolve().then(() => stream(child.stdout, () => {
        if (!child.stdout.readableEnded) stoppedByReader = stop();
      })).catch(error => {
        streamError = error instanceof Error ? error : new Error(String(error));
        stop();
      });
    } else child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length + chunk.length > MAX_OUTPUT_BYTES) {
        stdoutCut = true;
        stdout += chunk.subarray(0, Math.max(0, MAX_OUTPUT_BYTES - stdout.length)).toString("utf8");
        child.kill("SIGKILL");
      } else {
        stdout += chunk.toString("utf8");
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length + chunk.length > MAX_OUTPUT_BYTES) {
        stderrCut = true;
        stderr += chunk.subarray(0, Math.max(0, MAX_OUTPUT_BYTES - stderr.length)).toString("utf8");
      } else {
        stderr += chunk.toString("utf8");
      }
    });
    child.on("error", err => {
      spawnError = err.message;
    });
    child.on("close", (code, signal) => {
      exitCode = code;
      stoppedByReader &&= signal === "SIGKILL";
      closed = true;
      opts.signal?.removeEventListener("abort", stop);
      clearTimeout(timer);
      resolve();
    });
  });
  await streamDone;
  opts.signal?.throwIfAborted();
  if (streamError) throw streamError;

  if (spawnError !== null) {
    stderr += (stderr ? "\n" : "") + `[toolring] failed to run "${spec.command}": ${spawnError}`;
  }
  if (timedOut) {
    stderr += (stderr ? "\n" : "") + `[toolring] timed out after ${timeoutMs} ms and was killed.`;
  }

  const executable = basename(spec.command);
  const isGrep = process.platform === "win32" ? /^grep(?:\.exe)?$/i.test(executable) : executable === "grep";
  const noMatches = isGrep && exitCode === 1;
  return {
    ok: spawnError === null && !timedOut && (exitCode === 0 || noMatches || stoppedByReader),
    exitCode,
    stdout: stdoutCut ? stdout + "\n[toolring] output truncated at 256 KiB" : stdout,
    stderr: stderrCut ? stderr + "\n[toolring] stderr truncated at 256 KiB" : stderr,
    timedOut,
    argv,
    durationMs: Date.now() - started,
  };
}
