import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const DEFAULT_MUADDIB_DIST = path.resolve(
  __dirname,
  "..",
  "..",
  "dist",
  "index.js",
);

export const ACTION_TOOL_NAMES = Object.freeze(
  new Set(["craft", "raise_shield", "mine"]),
);

const FORWARDED_ENV_KEYS = [
  "PATH",
  "PATHEXT",
  "SystemRoot",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "HOME",
  "APPDATA",
  "LOCALAPPDATA",
  "GHOSTPROTOCOL_PATH",
  "MUADDIB_PROGRAM",
  "MUADDIB_ACTION_PROGRAM",
  "MUADDIB_ACTIONS",
  "MUADDIB_FUEL_RESERVE_MIN",
  "MUADDIB_JOURNAL",
  "MUADDIB_PLUGINS",
  "MUADDIB_LOCALE",
];

function buildSubprocessEnv(env = process.env) {
  const out = {};
  for (const key of FORWARDED_ENV_KEYS) {
    if (typeof env[key] === "string") {
      out[key] = env[key];
    }
  }
  return out;
}

export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
export const DEFAULT_ACTION_TIMEOUT_MS = 300_000;
export const DEFAULT_MAX_ACTION_TIMEOUT_MS = 1_800_000;

function parsePositiveMs(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/**
 * Lightweight zero-dependency MCP JSON-RPC 2.0 client over stdio.
 * Spawns Muad'Dib (`dist/index.js`) as a local subprocess, never exposes
 * environment secrets to browsers, and respects MUADDIB_ACTIONS / MUADDIB_JOURNAL.
 */
export class MuaddibMcpClient {
  constructor(options = {}) {
    this.distPath = options.distPath ?? DEFAULT_MUADDIB_DIST;
    this.mock = Boolean(options.mock);
    this.env = options.env ?? process.env;
    this.requestTimeoutMs = parsePositiveMs(
      options.requestTimeoutMs ?? this.env.CONSOLE_REQUEST_TIMEOUT_MS,
      DEFAULT_REQUEST_TIMEOUT_MS,
    );
    this.actionTimeoutMs = parsePositiveMs(
      options.actionTimeoutMs ?? this.env.CONSOLE_ACTION_TIMEOUT_MS,
      DEFAULT_ACTION_TIMEOUT_MS,
    );
    this.maxActionTimeoutMs = parsePositiveMs(
      options.maxActionTimeoutMs ?? this.env.CONSOLE_MAX_ACTION_TIMEOUT_MS,
      Math.max(DEFAULT_MAX_ACTION_TIMEOUT_MS, this.actionTimeoutMs * 4),
    );

    this.proc = null;
    this.rl = null;
    this.nextId = 1;
    this.pending = new Map();
    this.pendingByProgressToken = new Map();
    this.tools = [];
    this.status = "disconnected";
    this.lastError = null;
    this.stderrTail = [];
    this.onStatusChange = options.onStatusChange ?? null;
    this.onProgress = options.onProgress ?? null;
  }

  get actionsEnabled() {
    return String(this.env.MUADDIB_ACTIONS ?? "").trim() === "1";
  }

  get journalEnabled() {
    return String(this.env.MUADDIB_JOURNAL ?? "").trim() === "1";
  }

  setStatus(status, errorMessage = null) {
    this.status = status;
    this.lastError = errorMessage;
    if (typeof this.onStatusChange === "function") {
      this.onStatusChange({ status, error: errorMessage });
    }
  }

  async connect() {
    if (this.proc && this.status === "connected") {
      return;
    }
    if (!fs.existsSync(this.distPath)) {
      const msg = `Muad'Dib build not found at ${this.distPath}. Run 'npm run build' in the repo root first.`;
      this.setStatus("error", msg);
      throw new Error(msg);
    }

    this.setStatus("connecting", null);
    const args = [this.distPath];
    if (this.mock) args.push("--mock");

    const proc = spawn(process.execPath, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: buildSubprocessEnv(this.env),
    });
    this.proc = proc;

    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        this.stderrTail.push(trimmed);
        if (this.stderrTail.length > 30) this.stderrTail.shift();
      }
    });

    this.rl = readline.createInterface({ input: proc.stdout });
    this.rl.on("line", (line) => this.handleLine(line));

    proc.on("error", (err) => {
      this.rejectAllPending(err);
      this.setStatus("error", err.message);
    });

    proc.on("exit", (code, signal) => {
      const reason = `Muad'Dib subprocess exited (code=${code ?? "null"}, signal=${signal ?? "null"})`;
      this.rejectAllPending(new Error(reason));
      this.proc = null;
      if (this.status !== "disconnected") {
        this.setStatus("disconnected", code === 0 ? null : reason);
      }
    });

    await this.sendRequest("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "muaddib-console", version: "1.0.0" },
    });
    this.sendNotification("notifications/initialized", {});

    const listed = await this.sendRequest("tools/list", {});
    const rawTools = Array.isArray(listed?.tools) ? listed.tools : [];
    // Defense-in-depth: hide action tools even if a custom binary returned them while MUADDIB_ACTIONS is off.
    this.tools = this.actionsEnabled
      ? rawTools
      : rawTools.filter((t) => !ACTION_TOOL_NAMES.has(t.name));

    this.setStatus("connected", null);
  }

  handleLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (msg.method === "notifications/progress" && msg.params) {
      const token = msg.params.progressToken;
      if (token !== undefined) {
        const reqId = this.pendingByProgressToken.get(String(token));
        if (reqId !== undefined) {
          this.refreshPendingTimeout(reqId);
        }
      }
      if (typeof this.onProgress === "function") {
        this.onProgress(msg.params);
      }
      return;
    }
    if (typeof msg.id === "number" && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id);
      this.cleanupPending(msg.id, entry);
      if (msg.error) {
        entry.reject(
          new Error(msg.error.message || JSON.stringify(msg.error)),
        );
      } else {
        entry.resolve(msg.result);
      }
    }
  }

  cleanupPending(id, entry) {
    this.pending.delete(id);
    if (entry?.progressToken !== undefined) {
      this.pendingByProgressToken.delete(String(entry.progressToken));
    }
    if (entry?.timer) clearTimeout(entry.timer);
    if (entry?.maxTimer) clearTimeout(entry.maxTimer);
  }

  refreshPendingTimeout(id) {
    const entry = this.pending.get(id);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    entry.keepaliveCount = (entry.keepaliveCount || 0) + 1;
    entry.timer = setTimeout(() => {
      this.cleanupPending(id, entry);
      const err = new Error(
        `MCP request "${entry.method}" timed out after ${entry.timeoutMs}ms of inactivity (after ${entry.keepaliveCount} progress keepalive(s)).`,
      );
      err.code = "mcp_timeout";
      err.isTimeout = true;
      err.timeoutMs = entry.timeoutMs;
      err.outcomeUnknown = true;
      entry.reject(err);
    }, entry.timeoutMs);
  }

  rejectAllPending(err) {
    for (const [id, entry] of this.pending.entries()) {
      this.cleanupPending(id, entry);
      entry.reject(err);
    }
  }

  sendNotification(method, params) {
    if (!this.proc || !this.proc.stdin.writable) return;
    const payload = JSON.stringify({ jsonrpc: "2.0", method, params });
    this.proc.stdin.write(`${payload}\n`);
  }

  sendRequest(method, params, options = {}) {
    if (!this.proc || !this.proc.stdin.writable) {
      return Promise.reject(new Error("Muad'Dib MCP subprocess is not connected."));
    }
    const id = this.nextId++;
    const timeoutMs = parsePositiveMs(options.timeoutMs, this.requestTimeoutMs);
    const progressToken = options.progressToken;
    const maxTotalTimeoutMs =
      progressToken !== undefined && options.maxTotalTimeoutMs !== undefined
        ? parsePositiveMs(options.maxTotalTimeoutMs, Math.max(timeoutMs * 4, this.maxActionTimeoutMs))
        : null;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params });

    return new Promise((resolve, reject) => {
      const entry = {
        method,
        resolve,
        reject,
        timeoutMs,
        progressToken,
        keepaliveCount: 0,
        timer: null,
        maxTimer: null,
      };
      entry.timer = setTimeout(() => {
        this.cleanupPending(id, entry);
        const err = new Error(
          `MCP request "${method}" timed out after ${timeoutMs}ms.`,
        );
        err.code = "mcp_timeout";
        err.isTimeout = true;
        err.timeoutMs = timeoutMs;
        err.outcomeUnknown = true;
        reject(err);
      }, timeoutMs);

      if (maxTotalTimeoutMs !== null && maxTotalTimeoutMs > timeoutMs) {
        entry.maxTimer = setTimeout(() => {
          this.cleanupPending(id, entry);
          const err = new Error(
            `MCP request "${method}" exceeded hard ceiling of ${maxTotalTimeoutMs}ms.`,
          );
          err.code = "mcp_timeout";
          err.isTimeout = true;
          err.timeoutMs = maxTotalTimeoutMs;
          err.outcomeUnknown = true;
          reject(err);
        }, maxTotalTimeoutMs);
      }

      this.pending.set(id, entry);
      if (progressToken !== undefined) {
        this.pendingByProgressToken.set(String(progressToken), id);
      }
      this.proc.stdin.write(`${payload}\n`);
    });
  }

  getTools() {
    return this.tools.map((t) => ({ ...t }));
  }

  async callTool(name, args = {}, options = {}) {
    if (!this.actionsEnabled && ACTION_TOOL_NAMES.has(name)) {
      return {
        isError: true,
        parsed: {
          error: {
            code: "permission_denied",
            message: `Action tool "${name}" is disabled because MUADDIB_ACTIONS is not set to 1.`,
            retryable: false,
          },
        },
        rawText: JSON.stringify({
          error: {
            code: "permission_denied",
            message: `Action tool "${name}" is disabled because MUADDIB_ACTIONS is not set to 1.`,
            retryable: false,
          },
        }),
      };
    }

    const isConfirmedAction =
      ACTION_TOOL_NAMES.has(name) && args?.confirm === true;
    const reqParams = {
      name,
      arguments: args,
      ...(options?.progressToken !== undefined
        ? { _meta: { progressToken: options.progressToken } }
        : {}),
    };
    const result = await this.sendRequest("tools/call", reqParams, {
      timeoutMs:
        options?.timeoutMs ??
        (isConfirmedAction ? this.actionTimeoutMs : this.requestTimeoutMs),
      maxTotalTimeoutMs: isConfirmedAction
        ? (options?.maxTotalTimeoutMs ?? this.maxActionTimeoutMs)
        : undefined,
      progressToken: options?.progressToken,
    });
    const textPart = Array.isArray(result?.content)
      ? result.content.find((c) => c?.type === "text" && typeof c.text === "string")
      : null;
    const rawText = textPart ? textPart.text : "";
    let parsed = result?.structuredContent ?? null;
    if (parsed === null && rawText) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = { text: rawText };
      }
    }
    return {
      isError: Boolean(result?.isError),
      parsed,
      rawText,
    };
  }

  async close() {
    this.setStatus("disconnected", null);
    this.rejectAllPending(new Error("Muad'Dib MCP client closed."));
    if (this.rl) {
      this.rl.close();
      this.rl = null;
    }
    if (this.proc) {
      const proc = this.proc;
      this.proc = null;
      await new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (!settled) {
            settled = true;
            resolve();
          }
        };
        proc.once("exit", done);
        try {
          proc.stdin.end();
          proc.kill();
        } catch {
          done();
        }
        setTimeout(done, 1500);
      });
    }
  }
}

/**
 * Probes Muad'Dib `doctor` (read-only) to retrieve detected Ghost Protocol
 * dispatch mode (`direct` | `compact`) without spawning any extra MCP session.
 */
export async function probeDispatchMode({
  distPath = DEFAULT_MUADDIB_DIST,
  mock = false,
  env = process.env,
} = {}) {
  if (mock) {
    return { dispatchMode: "mock", actionDispatchMode: env.MUADDIB_ACTIONS === "1" ? "mock" : null };
  }
  if (!fs.existsSync(distPath)) {
    return { dispatchMode: "unknown", actionDispatchMode: null };
  }
  return new Promise((resolve) => {
    const proc = spawn(process.execPath, [distPath, "doctor"], {
      stdio: ["ignore", "pipe", "pipe"],
      env: buildSubprocessEnv(env),
    });
    let stdout = "";
    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        // ignore
      }
      resolve({ dispatchMode: "unknown", actionDispatchMode: null });
    }, 8000);

    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (d) => {
      stdout += d;
    });
    proc.on("close", () => {
      clearTimeout(timer);
      const readMatch = /Downstream dispatch mode:\s*(direct|compact)/i.exec(stdout);
      const actionMatch = /Action pairing[^\r\n]*\[dispatch:\s*(direct|compact)\]/i.exec(stdout);
      resolve({
        dispatchMode: readMatch ? readMatch[1].toLowerCase() : "unknown",
        actionDispatchMode: actionMatch ? actionMatch[1].toLowerCase() : null,
      });
    });
    proc.on("error", () => {
      clearTimeout(timer);
      resolve({ dispatchMode: "unknown", actionDispatchMode: null });
    });
  });
}

/**
 * Streams Muad'Dib CLI `watch` alert lines (read-only) into a callback so
 * watch alerts appear in the Console chat as system messages.
 */
export class MuaddibWatchStreamer {
  constructor(options = {}) {
    this.distPath = options.distPath ?? DEFAULT_MUADDIB_DIST;
    this.mock = Boolean(options.mock);
    this.intervalSeconds = options.intervalSeconds ?? 15;
    this.env = options.env ?? process.env;
    this.onAlert = options.onAlert ?? (() => {});
    this.proc = null;
    this.rl = null;
    this.active = false;
  }

  start() {
    if (this.proc || !fs.existsSync(this.distPath)) return;
    const args = [this.distPath, "watch", "--interval", String(this.intervalSeconds)];
    if (this.mock) args.push("--mock");

    const proc = spawn(process.execPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: buildSubprocessEnv(this.env),
    });
    this.proc = proc;
    this.active = true;

    this.rl = readline.createInterface({ input: proc.stdout });
    this.rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      // Forward alert/warning lines from Muad'Dib watch into chat.
      const alertMatch = /^\[([^\]]+)\]\s+\[(CRITICAL|WARN|ALERT|INFO)\]\s*(.+)$/i.exec(trimmed);
      if (alertMatch) {
        const [, timestamp, rawLevel, message] = alertMatch;
        const level = rawLevel.toLowerCase();
        if (level === "critical" || level === "warn" || level === "alert") {
          this.onAlert({
            timestamp,
            severity: level === "critical" ? "critical" : "warning",
            message,
            raw: trimmed,
          });
        }
      } else if (/ALERT|OVERHEAT|LOW FUEL|HULL|CARGO/i.test(trimmed) && !/watch started/i.test(trimmed)) {
        this.onAlert({
          timestamp: new Date().toISOString(),
          severity: /CRITICAL|OVERHEAT/i.test(trimmed) ? "critical" : "warning",
          message: trimmed,
          raw: trimmed,
        });
      }
    });

    proc.on("exit", () => {
      this.active = false;
      this.proc = null;
    });
    proc.on("error", () => {
      this.active = false;
      this.proc = null;
    });
  }

  stop() {
    this.active = false;
    if (this.rl) {
      this.rl.close();
      this.rl = null;
    }
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {
        // ignore
      }
      this.proc = null;
    }
  }
}
