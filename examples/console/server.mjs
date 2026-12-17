#!/usr/bin/env node
/**
 * Muad'Dib Console — Localhost-only conversational web UI server.
 * Zero framework dependencies (Node.js built-in http/SSE/child_process/fetch).
 *
 * Security invariants:
 * - Binds strictly to 127.0.0.1 (localhost only; refuses non-loopback hosts).
 * - GEMINI_API_KEY stays strictly in server process memory/env, never sent to browser.
 * - Spawns Muad'Dib MCP (`dist/index.js`) over local stdio.
 * - Respects MUADDIB_ACTIONS (off by default: action tools hidden & blocked) and MUADDIB_JOURNAL.
 * - Model calls to action tools ALWAYS force confirm:false; only explicit UI Confirm executes.
 */

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ConsoleSession,
  DEFAULT_GEMINI_MODEL,
} from "./gemini.mjs";
import {
  ACTION_TOOL_NAMES,
  DEFAULT_MUADDIB_DIST,
  MuaddibMcpClient,
  MuaddibWatchStreamer,
  probeDispatchMode,
} from "./mcp-client.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, "public");

export const LOCALHOST_ONLY = "127.0.0.1";
const ALLOWED_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

/**
 * Loads key=value pairs from examples/console/.env if present (never overwriting
 * already-set process.env variables). Zero dependencies.
 */
export function loadDotEnv(envPath = path.join(__dirname, ".env"), targetEnv = process.env) {
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (key && !(key in targetEnv)) {
      targetEnv[key] = val;
    }
  }
}

export function parseConsoleArgs(argv) {
  let mock = false;
  let port = Number(process.env.CONSOLE_PORT || 3847);
  let noWatch = false;
  let telemetryIntervalMs = Number(process.env.TELEMETRY_INTERVAL_MS || 15_000);
  let actionTimeoutMs = Number(process.env.CONSOLE_ACTION_TIMEOUT_MS || 300_000);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--mock") mock = true;
    else if (arg === "--no-watch") noWatch = true;
    else if (arg === "--port" && argv[i + 1]) port = Number(argv[++i]);
    else if (arg === "--poll-ms" && argv[i + 1]) {
      telemetryIntervalMs = Number(argv[++i]);
    } else if (arg === "--action-timeout-ms" && argv[i + 1]) {
      actionTimeoutMs = Number(argv[++i]);
    }
  }

  return {
    mock,
    port: Number.isFinite(port) && port >= 0 ? port : 3847,
    noWatch,
    telemetryIntervalMs:
      Number.isFinite(telemetryIntervalMs) && telemetryIntervalMs >= 1000
        ? telemetryIntervalMs
        : 15_000,
    actionTimeoutMs:
      Number.isFinite(actionTimeoutMs) && actionTimeoutMs > 0
        ? Math.floor(actionTimeoutMs)
        : 300_000,
  };
}

function readJsonBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        const err = new Error("Request body too large.");
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        const err = new Error("Invalid JSON request body.");
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};

/**
 * Creates and wires the complete Muad'Dib Console server (exported for tests).
 */
export async function createConsoleServer(options = {}) {
  const host = options.host ?? LOCALHOST_ONLY;
  if (!ALLOWED_LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `Muad'Dib Console is strictly localhost-only; refusing to bind non-loopback host "${host}".`,
    );
  }

  const env = options.env ?? process.env;
  const mock = Boolean(options.mock);
  const port = options.port ?? 3847;
  const distPath = options.distPath ?? DEFAULT_MUADDIB_DIST;
  const telemetryIntervalMs = options.telemetryIntervalMs ?? 15_000;
  const enableWatch = options.enableWatch ?? true;
  const apiKey = options.apiKey ?? env.GEMINI_API_KEY ?? "";
  const model = options.model ?? env.GEMINI_MODEL ?? DEFAULT_GEMINI_MODEL;

  const sseClients = new Set();
  const broadcast = (event, data) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(frame);
      } catch {
        sseClients.delete(res);
      }
    }
  };

  let dispatchMode = mock ? "mock" : "probing";
  let actionDispatchMode = null;
  let latestTelemetry = null;
  let session = null;
  let watchStreamer = null;

  const mcp =
    options.mcp ??
    new MuaddibMcpClient({
      distPath,
      mock,
      env,
      requestTimeoutMs: options.requestTimeoutMs,
      actionTimeoutMs: options.actionTimeoutMs,
      maxActionTimeoutMs: options.maxActionTimeoutMs,
      onStatusChange: () => {
        if (session) {
          broadcast("state", getStateSnapshot());
        }
      },
      onProgress: (params) => {
        broadcast("tool_progress", params);
      },
    });

  function getStateSnapshot() {
    const tools = mcp.getTools();
    const actionToolCount = tools.filter((t) => ACTION_TOOL_NAMES.has(t.name)).length;
    return {
      connected: mcp.status === "connected",
      status: mcp.status,
      error: mcp.lastError,
      mock,
      dispatch_mode: dispatchMode,
      action_dispatch_mode: actionDispatchMode,
      actions_enabled: mcp.actionsEnabled,
      journal_enabled: mcp.journalEnabled,
      gemini_configured: Boolean(session?.geminiConfigured),
      gemini_model: model,
      tool_count: tools.length,
      read_only_tool_count: tools.length - actionToolCount,
      action_tool_count: actionToolCount,
      watch_active: Boolean(watchStreamer?.active),
      telemetry: latestTelemetry,
    };
  }

  await mcp.connect();

  if (options.probeDispatch !== false) {
    const probed = await probeDispatchMode({ distPath, mock, env });
    dispatchMode = probed.dispatchMode;
    actionDispatchMode = probed.actionDispatchMode;
  }

  session = new ConsoleSession({
    mcp,
    apiKey,
    model,
    fetchImpl: options.fetchImpl,
    emit: broadcast,
  });

  let telemetryInFlight = null;
  let activeConfirmCount = 0;
  const refreshTelemetry = async () => {
    if (mcp.status !== "connected") return null;
    if (telemetryInFlight) return telemetryInFlight;
    telemetryInFlight = (async () => {
      try {
        const statusRes = await mcp.callTool("get_status", {});
        const riskRes = await mcp.callTool("risk_forecast", {});
        latestTelemetry = {
          updated_at: new Date().toISOString(),
          status_error: statusRes.isError ? statusRes.parsed?.error?.message ?? "error" : null,
          risk_error: riskRes.isError ? riskRes.parsed?.error?.message ?? "error" : null,
          status: statusRes.isError ? null : statusRes.parsed,
          risk: riskRes.isError ? null : riskRes.parsed,
        };
        broadcast("telemetry", latestTelemetry);
        return latestTelemetry;
      } catch (e) {
        latestTelemetry = {
          updated_at: new Date().toISOString(),
          status_error: e instanceof Error ? e.message : String(e),
          risk_error: null,
          status: null,
          risk: null,
        };
        broadcast("telemetry", latestTelemetry);
        return latestTelemetry;
      } finally {
        telemetryInFlight = null;
      }
    })();
    return telemetryInFlight;
  };

  if (enableWatch) {
    watchStreamer = new MuaddibWatchStreamer({
      distPath,
      mock,
      intervalSeconds: Math.max(2, Math.round(telemetryIntervalMs / 1000)),
      env,
      onAlert: (alert) => {
        broadcast("watch_alert", alert);
      },
    });
    watchStreamer.start();
  }

  await refreshTelemetry();
  const telemetryTimer = setInterval(() => {
    // Pause background telemetry polls while a confirmed action is actively running
    // so ~20 read RPCs never starve craft job polling on the serialized downstream queue.
    if (activeConfirmCount > 0) return;
    void refreshTelemetry();
  }, telemetryIntervalMs);
  telemetryTimer.unref?.();

  const keepaliveTimer = setInterval(() => {
    for (const res of sseClients) {
      try {
        res.write(": ping\n\n");
      } catch {
        sseClients.delete(res);
      }
    }
  }, 20_000);
  keepaliveTimer.unref?.();

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || "/", `http://${LOCALHOST_ONLY}`);
    const pathname = urlObj.pathname;

    try {
      if (req.method === "GET" && pathname === "/api/state") {
        sendJson(res, 200, getStateSnapshot());
        return;
      }

      if (req.method === "GET" && pathname === "/api/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Content-Type-Options": "nosniff",
        });
        sseClients.add(res);
        res.write(`event: state\ndata: ${JSON.stringify(getStateSnapshot())}\n\n`);
        if (latestTelemetry) {
          res.write(`event: telemetry\ndata: ${JSON.stringify(latestTelemetry)}\n\n`);
        }
        req.on("close", () => {
          sseClients.delete(res);
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/chat") {
        const body = await readJsonBody(req);
        const message = typeof body?.message === "string" ? body.message.trim() : "";
        if (!message) {
          sendJson(res, 400, { error: "message is required." });
          return;
        }
        const reply = await session.handleUserMessage(message);
        sendJson(res, 200, reply);
        return;
      }

      if (req.method === "POST" && pathname === "/api/confirm") {
        const body = await readJsonBody(req);
        const confirmationId =
          typeof body?.confirmation_id === "string" ? body.confirmation_id.trim() : "";
        if (!confirmationId) {
          sendJson(res, 400, { error: "confirmation_id is required." });
          return;
        }
        activeConfirmCount++;
        let result;
        try {
          result = await session.confirmPendingAction(confirmationId);
        } finally {
          activeConfirmCount = Math.max(0, activeConfirmCount - 1);
        }
        // Refresh live telemetry right after an executed/verified action.
        void refreshTelemetry();
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && pathname === "/api/cancel") {
        const body = await readJsonBody(req);
        const confirmationId =
          typeof body?.confirmation_id === "string" ? body.confirmation_id.trim() : "";
        if (!confirmationId) {
          sendJson(res, 400, { error: "confirmation_id is required." });
          return;
        }
        const result = session.cancelPendingAction(confirmationId);
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && pathname === "/api/reset") {
        session.reset();
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "POST" && pathname === "/api/telemetry/refresh") {
        const telemetry = await refreshTelemetry();
        sendJson(res, 200, { telemetry });
        return;
      }

      if (req.method === "GET") {
        const relFile = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
        const resolved = path.resolve(PUBLIC_DIR, relFile);
        if (
          !resolved.startsWith(PUBLIC_DIR) ||
          !fs.existsSync(resolved) ||
          !fs.statSync(resolved).isFile()
        ) {
          sendJson(res, 404, { error: "Not found" });
          return;
        }
        const ext = path.extname(resolved).toLowerCase();
        const content = fs.readFileSync(resolved);
        res.writeHead(200, {
          "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        res.end(content);
        return;
      }

      sendJson(res, 405, { error: "Method not allowed" });
    } catch (err) {
      const code = typeof err?.statusCode === "number" ? err.statusCode : 500;
      const message = err instanceof Error ? err.message : String(err);
      broadcast("server_error", { message });
      sendJson(res, code, { error: message });
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  const url = `http://${host}:${actualPort}`;

  const close = async () => {
    clearInterval(telemetryTimer);
    clearInterval(keepaliveTimer);
    watchStreamer?.stop();
    for (const res of sseClients) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
    await new Promise((resolve) => server.close(() => resolve()));
    await mcp.close();
  };

  return {
    server,
    host,
    port: actualPort,
    url,
    mcp,
    session,
    getStateSnapshot,
    refreshTelemetry,
    close,
  };
}

// CLI entrypoint when invoked directly: `node server.mjs [--mock] [--port 3847]`
const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMain) {
  loadDotEnv();
  const parsed = parseConsoleArgs(process.argv.slice(2));
  const instance = await createConsoleServer({
    host: LOCALHOST_ONLY,
    port: parsed.port,
    mock: parsed.mock,
    enableWatch: !parsed.noWatch,
    telemetryIntervalMs: parsed.telemetryIntervalMs,
    actionTimeoutMs: parsed.actionTimeoutMs,
  });

  const st = instance.getStateSnapshot();
  console.log(`Muad'Dib Console listening on ${instance.url} (localhost only)`);
  console.log(
    `  Mode:     ${st.mock ? "mock" : "live"} | Dispatch: ${st.dispatch_mode} | Tools: ${st.read_only_tool_count} read-only` +
      (st.actions_enabled ? ` + ${st.action_tool_count} action (confirm-gated)` : " (actions OFF)"),
  );
  console.log(
    `  Gemini:   ${st.gemini_configured ? `configured (${st.gemini_model})` : "NOT SET (local demo commands only; set GEMINI_API_KEY in .env)"}`,
  );
  console.log(
    `  Journal:  ${st.journal_enabled ? "ON (MUADDIB_JOURNAL=1)" : "OFF (default)"}`,
  );
  console.log("  Press Ctrl+C to stop.");

  const shutdown = async () => {
    console.log("\nStopping Muad'Dib Console...");
    await instance.close();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}
