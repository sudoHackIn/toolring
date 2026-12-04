/** A synchronous schema that reports errors with paths, such as a Zod schema. */
export interface ConnectionSettingsSchema<Settings> {
  safeParse(value: unknown):
    | { success: true; data: Settings }
    | { success: false; error: { issues: readonly ConnectionSettingsIssue[] } };
}

export interface ConnectionSettingsIssue {
  path: readonly PropertyKey[];
  message: string;
}

/** Export this definition as `connection` from a module with connection settings. */
export interface ConnectionDefinition<Settings, Client> {
  schema: ConnectionSettingsSchema<Settings>;
  /** Pin environment-derived connection defaults once for command planning and client creation. */
  resolveSettings?(settings: Settings): Settings;
  /** Aliases prepared together receive the same scope for sharing module resources. */
  connect(settings: Settings, scope?: object): Client | Promise<Client>;
}

export interface ToolProgress {
  progress: number;
  total?: number;
  message?: string;
}

/** Second argument of a Node.js handler or module operation. */
export interface ToolContext {
  /** Aborted when the request is cancelled or the downstream reader closes. */
  signal: AbortSignal;
  /** Send an update when the MCP client requested progress for the active call. */
  reportProgress(update: ToolProgress): Promise<void>;
}

/** Context of a tool operation that declares a connection. */
export interface ConnectionContext<Client> extends ToolContext {
  connection: Client;
}

/** Optional descriptions keyed by the exact names of exported operations. */
export type { OperationMetadata } from "./config.js";

/** Output bytes in order. String chunks are encoded as UTF-8. End the iterator to signal EOF. */
export type ToolOutputStream = AsyncIterable<string | Uint8Array>;

/** toolring's optional MCP stdout extension, protocol version 1. */
export const stdoutExtension = "io.github.config2mcp/stdout";
export const stdoutNotification = "notifications/io.github.config2mcp/stdout";

/** Implementations are trusted profile code. Parsing, binding and planning must be side-effect free. */
export interface CommandInput {
  command: string;
  argv: readonly string[];
}

export type CommandDestination =
  | { kind: "process"; argv: readonly string[] }
  | { kind: "module"; call: string; args: Record<string, unknown> };

export interface ModuleCommandAdapter<Parsed, Bound = Parsed> {
  requiresConnection?: boolean;
  parse(input: CommandInput): Parsed;
  /** Resolve defaults and reject explicit connection conflicts before any policy extension runs. */
  bind(parsed: Parsed, settings: Readonly<Record<string, unknown>> | undefined): Bound;
  /** Map a bound invocation to an operation exported by this module. */
  operation(bound: Bound): { call: string; args: Record<string, unknown> };
}

/** Adapter contract for profiles with an explicit legacy command backend. */
export interface CommandAdapter<Parsed, Bound = Parsed> extends Omit<ModuleCommandAdapter<Parsed, Bound>, "operation"> {
  transform(bound: Bound, backend: "process" | "module"): CommandDestination;
}

export interface CommandValidation<Bound = unknown> extends CommandInput {
  parsed: Bound;
  connection?: string;
}

export type CommandValidator<Bound = unknown> = (invocation: CommandValidation<Bound>) =>
  { action: "allow" | "deny" | "confirm"; reason?: string };

/** Receives the actual arguments of a named module operation after input defaults. */
export interface OperationValidation<Args = Record<string, unknown>> {
  call: string;
  connection?: string;
  args: Args;
}

export interface OperationValidationContext<Client = unknown> {
  /** Lazily obtain the client of this operation's bound connection. Throws for unbound operations. */
  getClient(): Promise<Client>;
}

export type PolicyVerdict = { action: "allow" | "deny" | "confirm"; reason?: string };
export type OperationValidator<Args = Record<string, unknown>, Client = unknown> = (
  operation: OperationValidation<Args>, context: OperationValidationContext<Client>,
) => PolicyVerdict | Promise<PolicyVerdict>;
