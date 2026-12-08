import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { ensureWebCrypto } from "./web-crypto.js";
import { isIPv6 } from "node:net";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { ToolringConfig } from "./config.js";
import { prepareServerRuntime, type CreateServerOptions } from "./server.js";

const idleMs = 30 * 60_000;
const loopbackHosts = ["127.0.0.1", "localhost", "[::1]"];

function authority(host: string, port: number, protocol: string) {
  const defaultPort = protocol === "https" ? 443 : 80;
  return (isIPv6(host) ? `[${host}]` : host) + (port === defaultPort ? "" : `:${port}`);
}

function validRequestOrigin(req: IncomingMessage, bindHost: string, protocol: string) {
  const port = req.socket.localPort!;
  const host = req.headers.host;
  const loopback = loopbackHosts.includes(isIPv6(bindHost) ? `[${bindHost}]` : bindHost);
  const hosts = loopback ? loopbackHosts : [bindHost, req.socket.localAddress!];
  const allowed = hosts.map(name => authority(name, port, protocol));
  if (loopback && !allowed.includes(host ?? "")) return false;
  const origin = req.headers.origin;
  return origin === undefined || allowed.some(name => origin === `${protocol}://${name}`);
}

function reject(res: ServerResponse, status: number, message: string) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
}

export async function serveHttp(
  cfg: ToolringConfig, opts: CreateServerOptions & { stateless?: boolean }, host: string, port: number,
  tls?: { cert: string; key: string; ca?: string; passphraseFile?: string },
) {
  ensureWebCrypto();
  const protocol = tls ? "https" : "http";
  const http = tls ? createHttpsServer({
    cert: readFileSync(tls.cert),
    key: readFileSync(tls.key),
    passphrase: tls.passphraseFile === undefined ? undefined : readFileSync(tls.passphraseFile, "utf8").replace(/\r?\n$/, ""),
    ca: tls.ca === undefined ? undefined : readFileSync(tls.ca),
    requestCert: tls.ca !== undefined,
    rejectUnauthorized: true,
  }) : createServer();
  const runtime = await prepareServerRuntime(cfg, opts);
  // Register the first peer before listen so invalid tool registrations fail at startup.
  let firstPeer: ReturnType<typeof runtime.openSession> | undefined = runtime.openSession();
  const sessions = new Map<string, ReturnType<typeof newSession>>();

  function newSession() {
    const peer = firstPeer ?? runtime.openSession();
    firstPeer = undefined;
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: opts.stateless ? undefined : randomUUID,
      onsessioninitialized: id => { sessions.set(id, session); },
    });
    let active = 0;
    let closed = false;
    let timer: NodeJS.Timeout | undefined;
    transport.onclose = () => {
      closed = true;
      clearTimeout(timer);
      if (transport.sessionId) sessions.delete(transport.sessionId);
    };
    const ready = peer.connect(transport);
    const session = {
      async handle(req: IncomingMessage, res: ServerResponse) {
        active++;
        clearTimeout(timer);
        res.once("close", () => {
          active--;
          if (active > 0 || closed) return;
          if (!transport.sessionId) void peer.close();
          else timer = setTimeout(() => { void peer.close(); }, idleMs).unref();
        });
        await ready;
        await transport.handleRequest(req, res);
      },
    };
    return session;
  }

  const methods = opts.stateless ? ["POST"] : ["GET", "POST", "DELETE"];
  http.on("request", async (req: IncomingMessage, res: ServerResponse) => {
    if (req.url?.split("?")[0] !== "/mcp") return reject(res, 404, "Unknown endpoint.");
    if (!validRequestOrigin(req, host, protocol)) return reject(res, 403, "Invalid Host or Origin.");
    if (!methods.includes(req.method ?? "")) {
      res.setHeader("Allow", methods.join(", "));
      return reject(res, 405, "Method not allowed.");
    }
    const id = req.headers["mcp-session-id"];
    if (id === undefined && req.method !== "POST") return reject(res, 400, "Missing MCP session ID.");
    try {
      const session = opts.stateless || id === undefined ? newSession() : typeof id === "string" && sessions.get(id);
      if (!session) return reject(res, 404, "Unknown MCP session.");
      await session.handle(req, res);
    } catch (error) {
      console.error("toolring: HTTP request failed:", error);
      if (res.headersSent) res.destroy();
      else reject(res, 500, "Internal server error.");
    }
  });

  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(port, host, () => { http.off("error", reject); resolve(); });
  });
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP listener.");
  return {
    url: `${protocol}://${authority(host, address.port, protocol)}/mcp`,
    async close() {
      const stopped = new Promise<void>(resolve => http.close(() => resolve()));
      http.closeAllConnections();
      await runtime.close();
      await stopped;
    },
  };
}
