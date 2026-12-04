import parser from "libpg-query";
import type { ModuleCommandAdapter } from "@sudohackin/toolring-mcp/module";
import { checkPsqlTarget, sqlAccess, type PsqlTarget } from "./connection.js";
import { psqlOperation } from "./sql.js";

// Command planners are synchronous. Initialize the same parser used by SQL execution.
await parser.loadModule();

const flags = new Map<string, keyof PsqlTarget | "sql">([
  ["-c", "sql"], ["--command", "sql"], ["-d", "database"], ["--dbname", "database"],
  ["-h", "host"], ["--host", "host"], ["-p", "port"], ["--port", "port"],
  ["-U", "user"], ["--username", "user"],
]);

export interface PsqlCommand {
  sql: string;
  explicit: PsqlTarget;
}

type BoundPsqlCommand = PsqlCommand & { call: ReturnType<typeof psqlOperation> };

const psql: ModuleCommandAdapter<PsqlCommand, BoundPsqlCommand> = {
  requiresConnection: true,
  parse({ argv }) {
    const explicit: PsqlTarget = {};
    let sql: string | undefined;
    for (let i = 0; i < argv.length; i++) {
      const token = argv[i];
      const long = token.startsWith("--");
      const end = long ? token.indexOf("=") : 2;
      const flag = end < 0 ? token : token.slice(0, end);
      const key = flags.get(flag);
      if (!key) throw new Error("Unsupported psql argument. Expected -c, -d, -h, -p or -U.");
      const attached = long ? end >= 0 : token.length > 2;
      const value = attached ? token.slice(long ? end + 1 : end) : argv[++i];
      if (!value || value.includes("\0") || (key !== "sql" && value.startsWith("-"))) {
        throw new Error(`Missing or invalid psql ${flag} value.`);
      }
      if (key === "sql") {
        if (sql !== undefined) throw new Error("Expected exactly one psql -c argument.");
        sql = value;
      } else {
        if (explicit[key] !== undefined) throw new Error(`Duplicate psql ${flag} selector.`);
        if (key === "database" && (/^postgres(?:ql)?:\/\//i.test(value) || value.includes("="))) {
          throw new Error("psql -d accepts a database name. Configure connection strings in the profile.");
        }
        if (key === "port" && (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535)) {
          throw new Error("Invalid psql port.");
        }
        explicit[key] = key === "port" ? String(Number(value)) : value;
      }
    }
    if (!sql?.trim()) throw new Error("Expected psql -c with one SQL statement.");
    return { sql, explicit };
  },
  bind(command, settings) {
    if (!settings) throw new Error("psql requires a PostgreSQL connection.");
    checkPsqlTarget(settings, command.explicit);
    return { ...command, call: psqlOperation(command.sql, sqlAccess.parse(settings)) };
  },
  operation({ call, sql }) {
    return { call, args: { sql: [sql] } };
  },
};

export const commandAdapters = { psql };
