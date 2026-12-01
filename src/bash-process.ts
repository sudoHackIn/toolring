import { spawn } from "node:child_process";
import { pipeline } from "node:stream/promises";
import type { PipelineStage } from "./pipeline-parser.js";
import { pipelineOutputLimit } from "./tool-stream.js";

/** The shell program contains only constant syntax and integer offsets. All caller data are positional arguments. */
export function runBashProcesses(
  stages: PipelineStage[], input: Buffer | AsyncIterable<Buffer>, env: NodeJS.ProcessEnv, signal: AbortSignal,
  stopSource?: () => void,
): Promise<Buffer> {
  signal.throwIfAborted();
  const args: string[] = [];
  const commands = stages.map(({ command, argv }) => {
    const start = args.length + 1;
    args.push(command, ...argv);
    const invocation = 'exec -- "${@:' + start + ':' + (argv.length + 1) + '}"';
    if (command !== "grep") return invocation;
    // grep uses status 1 for no matches. Normalize it before pipefail sees the stage.
    return `( (${invocation}); status=$?; if [[ $status == 1 ]]; then exit 0; fi; exit "$status" )`;
  });
  const grouped = process.platform !== "win32";
  const child = spawn("bash", ["--noprofile", "--norc", "-p", "-o", "pipefail", "-c", commands.join(" | "), "run_bash", ...args], {
    env, detached: grouped, stdio: ["pipe", "pipe", "pipe"],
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
      else if (code !== 0) reject(new Error(`Bash pipeline exited with ${code ?? termSignal}: ${Buffer.concat(stderr).toString().trim()}`));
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
