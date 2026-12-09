import { spawn } from "node:child_process";
import { isIP } from "node:net";
import { z } from "zod";
import type { ConnectionContext, ConnectionDefinition, ToolOutputStream } from "@sudohackin/toolring-mcp/module";

const word = z.string().refine(value => !value.includes("\0"), "SSH arguments cannot contain NUL");
const nonemptyWord = z.string().min(1).pipe(word);
const argv = z.tuple([nonemptyWord]).rest(word);
const execInput = z.union([
  z.object({ command: z.string().min(1) }).strict(),
  z.object({ script: nonemptyWord }).strict(),
  z.object({ argv }).strict(),
]);
const recipe = z.union([argv.transform(stage => [stage]), z.array(argv).nonempty()]);
const settings = z.object({
  host: z.string().refine(host => isIP(host) !== 0 || /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(host),
    "Expected an SSH host or config alias"),
  user: z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  configFile: nonemptyWord.optional(),
  identityFile: nonemptyWord.optional(),
  commands: z.record(z.string().regex(/^[a-z][a-z0-9_]*$/), recipe).default({}),
  allowArbitraryCommands: z.boolean().default(false),
}).strict();
type Settings = z.infer<typeof settings>;

// OpenSSH sends one command string to the account's shell. Preserve every argv boundary.
function quote(word: string) {
  return "'" + word.replaceAll("'", "'\\''") + "'";
}

class SshConnection {
  constructor(readonly settings: Settings) {}

  private remoteCommand(input: z.infer<typeof execInput>): string {
    if (!("command" in input)) {
      if (!this.settings.allowArbitraryCommands) throw new Error("SSH script or argv requires allowArbitraryCommands: true on this connection.");
      return "script" in input ? input.script : input.argv.map(quote).join(" ");
    }
    const { commands } = this.settings;
    if (!Object.hasOwn(commands, input.command)) throw new Error(`Unknown SSH command "${input.command}".`);
    const stages = commands[input.command].map(stage => stage.map(quote).join(" "));
    return stages.length === 1 ? stages[0] : "bash -o pipefail -c " + quote(stages.join(" | "));
  }

  argumentsFor(input: z.infer<typeof execInput>): string[] {
    const { host, user, port, configFile, identityFile } = this.settings;
    return [
      "-nTa", "-x", "-S", "none", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes",
      "-oClearAllForwardings=yes", "-oConnectTimeout=10",
      ...(configFile ? ["-F", configFile] : []),
      ...(identityFile ? ["-i", identityFile] : []),
      ...(port === undefined ? [] : ["-p", String(port)]), ...(user ? ["-l", user] : []),
      "--", host, this.remoteCommand(input),
    ];
  }
}

export const connection = {
  schema: settings,
  connect: (config: Settings) => new SshConnection(config),
} satisfies ConnectionDefinition<Settings, SshConnection>;

type ExecArgs = {
  /** Name of a command or pipeline in this connection's commands map. */
  command?: string;
  /** Script interpreted by the remote user's shell. Requires allowArbitraryCommands on this connection. */
  script?: string;
  /** Remote executable followed by literal arguments. Requires allowArbitraryCommands on this connection. */
  argv?: string[];
};

/** Stream stdout over SSH. Supply exactly one of script, command or argv.
 * @example {"script":"tail -f /logs/my-logs.log"}
 */
export async function* exec(args: ExecArgs, ctx: ConnectionContext<SshConnection>): ToolOutputStream {
  if (!(ctx.connection instanceof SshConnection)) throw new Error("ssh.exec requires an SSH connection.");
  const input = execInput.parse(args);
  ctx.signal.throwIfAborted();
  const child = spawn("ssh", ctx.connection.argumentsFor(input), { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const stop = () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); };
  ctx.signal.addEventListener("abort", stop, { once: true });
  let failure: Error | undefined;
  child.once("error", error => { failure = error; });
  const closed = new Promise<number | null>(resolve => child.once("close", resolve));

  // Drain stderr independently so a verbose remote process cannot stall stdout.
  const diagnostic = Buffer.alloc(8192);
  let size = 0;
  child.stderr.on("data", (chunk: Buffer) => { size += chunk.copy(diagnostic, size); });
  try {
    yield* child.stdout;
    const code = await closed;
    ctx.signal.throwIfAborted();
    if (failure) throw failure;
    if (code !== 0) {
      const subject = "script" in input ? "SSH script" : `SSH command "${"command" in input ? input.command : input.argv[0]}"`;
      const message = diagnostic.toString("utf8", 0, size).trim();
      throw new Error(`${subject} failed (${child.signalCode ?? "exit " + code})${message ? ": " + message : ""}`);
    }
  } finally {
    ctx.signal.removeEventListener("abort", stop);
    stop();
    await closed;
  }
}

export { operationMetadata } from "./operation-metadata.generated.js";
