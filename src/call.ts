import { z } from "zod";
import { prefixedName, type ToolringConfig, type ToolSpec } from "./config.js";
import { prepareConnections } from "./connections.js";
import { buildZodShape, parseInput } from "./schema.js";
import { createToolHandler, type CreateServerOptions } from "./server.js";

export async function callConfiguredTool(
  cfg: ToolringConfig, name: string, tokens: string[], opts: CreateServerOptions,
) {
  const spec = cfg.tools.find(tool => prefixedName(cfg, tool) === name);
  if (!spec) throw new Error(`Unknown tool "${name}". Run "toolring inspect <config.yaml>" to list the published names.`);

  const input = z.object(buildZodShape(spec)).strict().safeParse(parseInput(spec, tokens));
  if (!input.success) {
    const issues = input.error.issues.map(issue => [issue.path.join("."), issue.message].filter(Boolean).join(": "));
    throw new Error(`Invalid arguments for "${name}": ${issues.join("; ")}`);
  }
  const connections = await prepareConnections(cfg, opts);
  const invoke = createToolHandler(cfg, spec, opts, connections);
  return invoke(input.data);
}
