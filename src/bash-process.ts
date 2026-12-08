import { spawn } from "node:child_process";
import { basename, isAbsolute } from "node:path";
import { pipeline } from "node:stream/promises";
import type { PipelineStage } from "./pipeline-parser.js";
import { pipelineOutputLimit } from "./tool-stream.js";

export class PipelineExitError extends Error {
  constructor(readonly code: number, readonly stdout: Buffer, readonly stderr: string) {
    super(`Bash pipeline exited with ${code}: ${stderr.trim()}`);
  }
}

function isBash(shell: string) {
  return /^bash(?:\.exe)?$/i.test(basename(shell));
}

/** Only integer offsets enter shell source. Command names and arguments are positional parameters. */
function shellArgs(shell: string, stages: PipelineStage[]) {
  const bash = isBash(shell);
  const args: string[] = [];
  const commands = stages.map(({ command, argv }, index) => {
    const start = args.length + 1;
    args.push(command, ...argv);
    if (!bash) {
      const words = Array.from({ length: argv.length + 1 }, (_, i) => '"${' + (start + i) + '}"');
      return `run_stage ${index + 1} ${words.join(" ")}`;
    }
    const invocation = 'exec -- "${@:' + start + ':' + (argv.length + 1) + '}"';
    if (command !== "grep") return invocation;
    // grep uses status 1 for no matches. Normalize it before pipefail sees the stage.
    return `( (${invocation}); status=$?; if [[ $status == 1 ]]; then exit 0; fi; exit "$status" )`;
  });
  if (bash) return ["--noprofile", "--norc", "-p", "-o", "pipefail", "-c", commands.join(" | "), "run_bash", ...args];

  // POSIX sh may lack pipefail. Keep stdout on fd 3 and send each stage's status
  // on fd 4 to a reader that returns the rightmost failure, regardless of exit order.
  const program = `run_stage() {
    stage=$1
    shift
    (exec "$@" 4>&-)
    code=$?
    if [ "$1" = grep ] && [ "$code" -eq 1 ]; then code=0; fi
    printf '%s %s\\n' "$stage" "$code" >&4
  }
  exec 3>&1
  (
    exec 4>&1 >&3 3>&-
    ${commands.join(" | ")}
  ) | (
    last=0
    result=0
    seen=0
    while read -r stage code; do
      seen=$((seen + 1))
      if [ "$code" -ne 0 ] && [ "$stage" -gt "$last" ]; then last=$stage; result=$code; fi
    done
    [ "$seen" -eq ${stages.length} ] || exit 1
    exit "$result"
  )`;
  return ["-c", program, "run_bash", ...args];
}

export function runBashProcesses(
  stages: PipelineStage[], input: Buffer | AsyncIterable<Buffer>, env: NodeJS.ProcessEnv, signal: AbortSignal,
  stopSource?: () => void, shell = "bash", cwd?: string,
): Promise<Buffer> {
  return runShell(shell, shellArgs(shell, stages), input, env, signal, cwd, stopSource);
}

/** Return the shell's logical PWD and the physical directory for the next spawn, separately from cd's stdout. */
export async function runShellCd(argv: string[], env: NodeJS.ProcessEnv, signal: AbortSignal, cwd: string, shell = "bash") {
  const flags = isBash(shell) ? ["--noprofile", "--norc", "-p"] : [];
  // Some shells unset OLDPWD at startup even when it is present in the environment.
  const previous = env.OLDPWD;
  const pwd = process.platform === "win32" ? "pwd -W" : "pwd -P";
  const script = (previous === undefined ? "" : 'OLDPWD=$1; shift\n') + 'cd "$@" && printf \'\\000%s\\000\' "$PWD" && ' + pwd;
  const args = [...flags, "-c", script, "run_bash", ...(previous === undefined ? [] : [previous]), ...argv];
  const result = await runShell(shell, args, Buffer.alloc(0), env, signal, cwd);
  const marker = result.indexOf(0);
  const end = result.indexOf(0, marker + 1);
  const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const logical = decode.decode(result.subarray(marker + 1, end));
  const directory = decode.decode(result.subarray(end + 1, -1)); // Strip only pwd's terminating LF.
  if (marker < 0 || end < 0 || result.at(-1) !== 10 || !isAbsolute(directory) || directory.includes("\0")) {
    throw new Error("The shell did not report its working directory.");
  }
  return { directory, logical, stdout: result.subarray(0, marker) };
}

function runShell(shell: string, args: string[], input: Buffer | AsyncIterable<Buffer>, env: NodeJS.ProcessEnv,
  signal: AbortSignal, cwd?: string, stopSource?: () => void): Promise<Buffer> {
  signal.throwIfAborted();
  const grouped = process.platform !== "win32";
  const child = spawn(shell, args, {
    cwd, env, detached: grouped, stdio: ["pipe", "pipe", "pipe"],
  });
  return new Promise((resolve, reject) => {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let bytes = 0;
    let failure: Error | undefined;
    function stop(error: Error) {
      if (failure) return;
      failure = error;
      stopSource?.();
      if (!child.pid) return;
      try {
        if (grouped) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ESRCH") child.kill("SIGKILL");
      }
    }
    const abort = () => stop(new Error("Pipeline cancelled."));
    signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => stop(new Error("Bash pipeline timed out.")), 30_000);
    function collect(chunks: Buffer[], chunk: Buffer) {
      bytes += chunk.length;
      if (bytes > pipelineOutputLimit) stop(new Error("Bash pipeline output exceeded 256 KiB."));
      else chunks.push(chunk);
    }
    child.stdout.on("data", (chunk: Buffer) => collect(stdout, chunk));
    child.stderr.on("data", (chunk: Buffer) => collect(stderr, chunk));
    child.stdin.on("error", (e: NodeJS.ErrnoException) => {
      if (e.code !== "EPIPE" && e.code !== "ERR_STREAM_DESTROYED") stop(e);
    });
    let readerClosed = false;
    child.stdin.once("close", () => {
      readerClosed = true;
      stopSource?.();
    });
    child.on("error", stop);
    child.once("close", (code, termSignal) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      if (failure) reject(failure);
      else if (code === null) reject(new Error(`Bash pipeline exited with ${termSignal}: ${Buffer.concat(stderr).toString().trim()}`));
      else if (code !== 0) reject(new PipelineExitError(code, Buffer.concat(stdout), Buffer.concat(stderr).toString()));
      else resolve(Buffer.concat(stdout));
    });
    if (Buffer.isBuffer(input)) child.stdin.end(input);
    else {
      // Await each write in the stream machinery so a slow reader throttles the producer.
      async function* checkedInput(source: AsyncIterable<Buffer>) {
        try { yield* source; }
        catch (error) {
          if (!readerClosed) stop(error instanceof Error ? error : new Error(String(error)));
          throw error;
        }
      }
      void pipeline(checkedInput(input), child.stdin).catch((error: NodeJS.ErrnoException) => {
        if (!readerClosed && error.code !== "EPIPE" && error.code !== "ERR_STREAM_PREMATURE_CLOSE"
          && error.code !== "ERR_STREAM_DESTROYED") stop(error);
      });
    }
  });
}
