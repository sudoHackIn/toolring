import { isDeepStrictEqual } from "node:util";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RequestId } from "@modelcontextprotocol/sdk/types.js";
import type { ToolringConfig, CommandToolSpec, ModuleCall } from "./config.js";
import { splitModuleCall } from "./modules.js";

type Policy = NonNullable<ToolringConfig["call-policy"]>;
export type Action = Policy["default"];

// A piped value becomes known at dispatch. For preflight consider a possible grant,
// but apply a denial early only when all of its conditions are already certain.
function matchesArgs(condition: Record<string, unknown>, args: Record<string, unknown>, action: Action, pending?: ReadonlySet<string>) {
  return Object.entries(condition).every(([key, value]) => pending?.has(key)
    ? action !== "deny"
    : Object.hasOwn(args, key) && isDeepStrictEqual(args[key], value));
}

export function selectAction(matches: { action: Action }[], fallback: Action): Action {
  if (matches.some(rule => rule.action === "deny")) return "deny";
  if (matches.some(rule => rule.action === "confirm")) return "confirm";
  return matches.length ? "allow" : fallback;
}

export function commandAction(policy: NonNullable<CommandToolSpec["command-policy"]>, args: Record<string, unknown>, pending?: ReadonlySet<string>) {
  return selectAction(policy.rules.filter(rule => matchesArgs(rule.when, args, rule.action, pending)), policy.default);
}

export function matchingRules<R extends Policy["rules"][number]>(policy: { rules: R[] }, call: ModuleCall, args: Record<string, unknown>, pending?: ReadonlySet<string> | null) {
  // Select by name first so an argument or connection mismatch cannot reopen a wildcard grant.
  const exact = policy.rules.filter(rule => rule.call === call.call);
  const [alias] = splitModuleCall(call.call);
  const candidates = exact.length ? exact : policy.rules.filter(rule => rule.call === `${alias}.*`);
  const keys = Object.keys(args);
  return candidates.filter(rule => {
    if (rule.connection !== undefined && rule.connection !== call.connection) return false;
    const allowed = rule["allowed-args"];
    // null means stdin will supply the entire argument object.
    if (pending === null) return rule.action !== "deny" || (!allowed && !Object.keys(rule.when ?? {}).length);
    if (allowed && keys.some(key => !allowed.includes(key))) return false;
    if (allowed && rule.action === "deny" && pending && [...pending].some(key => !allowed.includes(key))) return false;
    return matchesArgs(rule.when ?? {}, args, rule.action, pending);
  });
}

export function moduleAction(policy: Policy, call: ModuleCall, args: Record<string, unknown>, pending?: ReadonlySet<string> | null) {
  return selectAction(matchingRules(policy, call, args, pending), policy.default);
}

/** Decide the whole request before any step opens a connection or executes. */
export async function authorizeCalls(
  policy: Policy | undefined, calls: readonly ModuleCall[], args: Record<string, unknown>,
  confirm: (invocation: Record<string, unknown>) => Promise<void>, dryRun?: boolean, reasons: string[] = [],
): Promise<void> {
  let needsConfirmation = reasons.length > 0;
  for (const call of calls) {
    const action = policy ? moduleAction(policy, call, args) : "allow";
    if (action === "deny") throw new Error(`Call policy denied ${call.call} with these arguments and connection.`);
    if (action === "confirm") needsConfirmation = true;
  }
  if (!needsConfirmation || dryRun) return;
  await confirm({ calls, args, ...(reasons.length && { reasons }) });
}

export async function confirmInvocation(
  invocation: Record<string, unknown>, server?: McpServer["server"], request?: { requestId: RequestId; signal: AbortSignal },
) {
  if (!server?.getClientCapabilities()?.elicitation?.form || !request) {
    throw new Error("Call policy requires user confirmation through an MCP client with form elicitation.");
  }
  const result = await server.elicitInput({
    mode: "form",
    message: `Approve this invocation once?\n${JSON.stringify(invocation, null, 2)}`,
    requestedSchema: {
      type: "object",
      properties: { approve: { type: "boolean", title: "Approve execution", default: false } },
      required: ["approve"],
    },
  }, { relatedRequestId: request.requestId, signal: request.signal });
  if (request.signal.aborted || result.action !== "accept" || result.content?.approve !== true) {
    throw new Error("Call policy did not receive user approval. Nothing was executed.");
  }
}
