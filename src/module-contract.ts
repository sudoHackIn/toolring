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
