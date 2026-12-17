import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

export const DEFAULT_GHOSTPROTOCOL_PATH =
  "E:\\CCP\\EVE Frontier\\stillness\\bin64\\ghostprotocol.exe";

export const DEFAULT_MUADDIB_PROGRAM = "muaddib";
export const LEGACY_PROGRAM_NAME = "ghost-protocol-mcp";
export const MUADDIB_PROGRAM_ENV = "MUADDIB_PROGRAM";

export function resolveProgramName(
  override?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (override && override.trim()) {
    return override.trim();
  }
  const fromEnv = env[MUADDIB_PROGRAM_ENV]?.trim();
  return fromEnv ? fromEnv : DEFAULT_MUADDIB_PROGRAM;
}

export function buildGhostProtocolArgs(
  program?: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  return ["--program", resolveProgramName(program, env), "mcp"];
}

export const GHOSTPROTOCOL_ARGS = [
  "--program",
  DEFAULT_MUADDIB_PROGRAM,
  "mcp",
] as const;

/**
 * Explicit trust-boundary allowlist of read-only `observe` tools named in
 * docs/official-tools.md for composing our v1 tools.
 *
 * Excludes all action/mutating scopes (nav, ship, cargo, industry, character,
 * build, combat, fleet, social, wallet, ui, player), all UI/tutorial mutators
 * inside `observe` (answer_prompt, dismiss_keeper_message, restart_tutorial,
 * skip_objective, skip_tutorial), all wallet/identity tools, and all
 * other-player/position-exposing tools (list_ships, list_nearby, list_overview,
 * list_beacons, list_visible_structures, list_markers, official get_ship_state).
 */
export const DOWNSTREAM_ALLOWLIST = Object.freeze([
  "available_commands",
  "get_guidance",
  "get_map_info",
  "get_rock_analysis",
  "get_ship_stats",
  "get_system_map",
  "get_temperature",
  "get_vitals",
  "list_cargo",
  "list_industry",
  "list_landmarks",
  "list_modules",
  "list_objectives",
  "list_recipes",
  "list_sections",
  "list_sites",
  "list_targets",
  "preview_recipe",
  "show_info",
] as const);

export function resolveGhostProtocolPath(override?: string): string {
  if (override && override.trim()) {
    return override.trim();
  }
  const envPath = process.env.GHOSTPROTOCOL_PATH?.trim();
  return envPath ? envPath : DEFAULT_GHOSTPROTOCOL_PATH;
}

export type AllowedDownstreamTool = (typeof DOWNSTREAM_ALLOWLIST)[number];

const ALLOWLIST_SET: ReadonlySet<string> = new Set(DOWNSTREAM_ALLOWLIST);

export const BRIDGE_ERROR_CODES = [
  "capability_unavailable",
  "api_disabled",
  "not_connected",
  "permission_denied",
] as const;

export type BridgeErrorCode = (typeof BRIDGE_ERROR_CODES)[number];

export class BridgeError extends Error {
  public readonly retryable = false as const;
  public readonly dispatched?: boolean;
  public readonly outcomeUnknown?: boolean;

  constructor(
    public code: BridgeErrorCode,
    message: string,
    meta?: { dispatched?: boolean; outcomeUnknown?: boolean },
  ) {
    super(message);
    this.name = "BridgeError";
    if (meta?.dispatched !== undefined) this.dispatched = meta.dispatched;
    if (meta?.outcomeUnknown !== undefined) this.outcomeUnknown = meta.outcomeUnknown;
  }
}

export function isAllowedDownstreamTool(name: string): name is AllowedDownstreamTool {
  return ALLOWLIST_SET.has(name);
}

export function assertAllowedDownstreamTool(
  name: string,
): asserts name is AllowedDownstreamTool {
  if (!isAllowedDownstreamTool(name)) {
    throw new BridgeError(
      "permission_denied",
      `Downstream tool "${name}" is blocked by the read-only allowlist.`,
    );
  }
}

export type DownstreamDispatchMode = "direct" | "compact";

/**
 * Ghost Protocol MCP server meta tools exposed in compact 8-tool mode
 * (where game commands are routed through `call_command({ name, params })`).
 */
const COMPACT_MCP_META_TOOLS: ReadonlySet<string> = new Set([
  "find_commands",
  "describe_command",
  "call_command",
  "wait_for_event",
  "use_character",
  "pilot_task",
  "pilot_task_status",
  "pilot_task_stop",
]);

/**
 * Determines dispatch mode from MCP `tools/list` names:
 * - `"compact"` when `call_command` is present and direct game tools are absent.
 * - `"direct"` otherwise.
 */
export function detectDispatchModeFromToolNames(
  names: Iterable<string>,
): DownstreamDispatchMode {
  let hasCallCommand = false;
  let hasDirectGameTool = false;
  for (const name of names) {
    if (name === "call_command") {
      hasCallCommand = true;
    } else if (!COMPACT_MCP_META_TOOLS.has(name)) {
      hasDirectGameTool = true;
    }
  }
  return hasCallCommand && !hasDirectGameTool ? "compact" : "direct";
}

export interface DownstreamMcpTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface DownstreamCaller {
  connect(): Promise<void>;
  callTool<T = unknown>(
    name: string,
    args?: Record<string, unknown>,
  ): Promise<T>;
  /** Strictly read-only MCP `tools/list` discovery (never invokes a tool). */
  listTools?(): Promise<DownstreamMcpTool[]>;
  /** Cached dispatch mode detected on connect ("direct" | "compact" | null). */
  getDispatchMode?(): DownstreamDispatchMode | null;
  close?(): Promise<void>;
}

export interface DownstreamClientOptions {
  command?: string;
  program?: string;
  args?: readonly string[];
  env?: Record<string, string>;
  /** Optional transport override (e.g. InMemoryTransport in tests). */
  transport?: Transport;
  /** Optional transport factory used on initial connect and single pipe reconnect (tests). */
  transportFactory?: () => Transport;
}

interface ExtractedError {
  tokens: string[];
  message: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function tryParseJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
    return undefined;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

function extractErrorDetails(input: unknown): ExtractedError {
  const tokens: string[] = [];
  let message = "";

  const collectRecord = (rec: Record<string, unknown>) => {
    for (const key of ["code", "reason", "game_error", "error_code"]) {
      if (typeof rec[key] === "string" && rec[key]) {
        tokens.push(rec[key].toLowerCase());
      }
    }
    if (typeof rec.error === "string" && rec.error) {
      tokens.push(rec.error.toLowerCase());
      if (!message) message = rec.error;
    } else {
      const nestedErr = asRecord(rec.error);
      if (nestedErr) collectRecord(nestedErr);
    }
    const nestedDetail = asRecord(rec.detail);
    if (nestedDetail) collectRecord(nestedDetail);
    if (typeof rec.message === "string" && rec.message) {
      message = rec.message;
    }
  };

  if (input instanceof Error) {
    const errWithCode = input as Error & { code?: unknown; data?: unknown };
    if (typeof errWithCode.code === "string" || typeof errWithCode.code === "number") {
      tokens.push(String(errWithCode.code).toLowerCase());
    }
    const parsed = tryParseJson(input.message);
    const parsedRec = asRecord(parsed);
    if (parsedRec) {
      collectRecord(parsedRec);
    }
    if (!message) message = input.message;
    const dataRec = asRecord(errWithCode.data);
    if (dataRec) collectRecord(dataRec);
  } else if (typeof input === "string") {
    const parsed = tryParseJson(input);
    const parsedRec = asRecord(parsed);
    if (parsedRec) {
      collectRecord(parsedRec);
    }
    if (!message) message = input;
  } else {
    const rec = asRecord(input);
    if (rec) {
      collectRecord(rec);
    }
    if (!message) message = String(input);
  }

  return { tokens, message: message || "Downstream request failed." };
}

function classifyErrorCode(tokens: string[], message: string): BridgeErrorCode {
  const haystack = `${tokens.join(" ")} ${message.toLowerCase()}`;

  // Kill-switch / API disabled server-side takes precedence — never retry.
  if (
    tokens.some((t) =>
      [
        "api_disabled",
        "kill_switch",
        "kill-switch",
        "external_programs_disabled",
        "server_disabled",
      ].includes(t),
    ) ||
    /\b(api_disabled|api disabled|kill[_ -]?switch|disabled server-side|external_programs_disabled)\b/.test(
      haystack,
    )
  ) {
    return "api_disabled";
  }

  // Permission / pairing refusal — Deny ends the session's asking.
  if (
    tokens.some((t) =>
      [
        "permission_denied",
        "scope_denied",
        "not_paired",
        "not_allowed",
        "access_denied",
        "denied",
        "revoked",
      ].includes(t),
    ) ||
    /\b(permission_denied|scope_denied|not_paired|not allowed|access denied|revoked)\b/.test(
      haystack,
    )
  ) {
    return "permission_denied";
  }

  // Connection / transport / client lifecycle errors.
  if (
    tokens.some((t) =>
      [
        "not_connected",
        "no_client",
        "pipe_error",
        "disconnected",
        "no_character",
        "not_in_game",
        "enoent",
        "epipe",
        "econnrefused",
        "econnreset",
      ].includes(t),
    ) ||
    /\b(not_connected|no_client|pipe_error|pipe to the client failed|broken pipe|disconnected|no_character|not_in_game|connection closed|not connected|transport closed|enoent|epipe|spawn)\b/.test(
      haystack,
    )
  ) {
    return "not_connected";
  }

  // Everything else (no_ship, ship_not_loaded, protocol_mismatch, unknown_*,
  // game_error, refused, removed, malformed response) maps to capability_unavailable.
  return "capability_unavailable";
}

/**
 * Returns true when an error indicates a broken/closed downstream pipe or
 * dropped MCP transport (e.g. `"pipe to the client failed"`), and NEVER for
 * kill-switch (`api_disabled`) or pairing/permission refusals.
 */
export function isPipeClosedError(error: unknown): boolean {
  if (error instanceof BridgeError) {
    if (error.code === "api_disabled" || error.code === "permission_denied") {
      return false;
    }
  }
  const { tokens, message } = extractErrorDetails(error);
  const haystack = `${tokens.join(" ")} ${message.toLowerCase()}`;
  if (
    /\b(api_disabled|kill[_ -]?switch|permission_denied|scope_denied|not_paired|revoked)\b/.test(
      haystack,
    )
  ) {
    return false;
  }
  return (
    tokens.some((t) =>
      ["pipe_error", "epipe", "econnreset", "disconnected"].includes(t),
    ) ||
    /pipe to the client failed|pipe_error|broken pipe|connection closed|transport closed|\bepipe\b|\beconnreset\b|\bdisconnected\b|\bnot connected\b/.test(
      haystack,
    )
  );
}

export function mapDownstreamError(error: unknown, context?: string): BridgeError {
  if (error instanceof BridgeError) {
    return error;
  }
  const { tokens, message } = extractErrorDetails(error);
  const code = classifyErrorCode(tokens, message);
  const formatted =
    context && !message.includes(context) ? `${context}: ${message}` : message;
  return new BridgeError(code, formatted);
}

function extractTextFromCallResult(
  result: Awaited<ReturnType<Client["callTool"]>>,
): string | null {
  if ("content" in result && Array.isArray(result.content)) {
    const textParts = result.content
      .filter(
        (item): item is { type: "text"; text: string } =>
          typeof item === "object" &&
          item !== null &&
          item.type === "text" &&
          typeof item.text === "string",
      )
      .map((item) => item.text);
    if (textParts.length > 0) {
      return textParts.join("\n");
    }
  }
  return null;
}

export class DownstreamClient implements DownstreamCaller {
  private readonly command: string;
  private readonly args: string[];
  private readonly env?: Record<string, string>;
  private readonly injectedTransport?: Transport;
  private readonly transportFactory?: () => Transport;

  private client: Client | null = null;
  private transport: Transport | null = null;
  private connected = false;
  private dispatchMode: DownstreamDispatchMode | null = null;
  private sessionDeniedMessage: string | null = null;
  private apiDisabledMessage: string | null = null;
  private callQueue: Promise<void> = Promise.resolve();

  constructor(options: DownstreamClientOptions = {}) {
    this.command = resolveGhostProtocolPath(options.command);
    this.args = options.args
      ? [...options.args]
      : buildGhostProtocolArgs(options.program, options.env ?? process.env);
    this.env = options.env;
    this.injectedTransport = options.transport;
    this.transportFactory = options.transportFactory;
  }

  getSpawnArgs(): readonly string[] {
    return [...this.args];
  }

  getDispatchMode(): DownstreamDispatchMode | null {
    return this.dispatchMode;
  }

  /** Serializes all downstream RPCs FIFO on this client so polls cannot interleave. */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.callQueue.then(fn, fn);
    this.callQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private assertSessionOpen(): void {
    if (this.apiDisabledMessage !== null) {
      throw new BridgeError("api_disabled", this.apiDisabledMessage);
    }
    if (this.sessionDeniedMessage !== null) {
      throw new BridgeError("permission_denied", this.sessionDeniedMessage);
    }
  }

  /** Clears stale transport state and non-kill-switch latch before a single pipe reconnect. */
  private async resetForPipeReconnect(): Promise<void> {
    this.sessionDeniedMessage = null;
    await this.closeTransportOnly();
  }

  private async closeTransportOnly(): Promise<void> {
    this.connected = false;
    this.dispatchMode = null;
    const client = this.client;
    const transport = this.transport;
    this.client = null;
    this.transport = null;
    if (client) {
      try {
        await client.close();
      } catch {
        // Ignore close errors during reconnect/shutdown.
      }
    }
    if (transport) {
      try {
        await transport.close();
      } catch {
        // Ignore close errors during reconnect/shutdown.
      }
    }
  }

  private recordTerminalError(err: BridgeError, rawDetails?: ExtractedError): void {
    if (err.code === "api_disabled") {
      this.apiDisabledMessage = err.message;
      this.connected = false;
      return;
    }
    if (err.code === "permission_denied") {
      // Pairing denial / revocation ends asking for the rest of the session.
      const tokens = rawDetails?.tokens ?? [];
      const isPairingDenial =
        tokens.includes("not_paired") ||
        tokens.includes("permission_denied") ||
        tokens.includes("denied") ||
        tokens.includes("revoked") ||
        !tokens.includes("scope_denied");
      if (isPairingDenial) {
        this.sessionDeniedMessage = err.message;
        this.connected = false;
      }
    }
  }

  private async fetchToolsRaw(client: Client): Promise<DownstreamMcpTool[]> {
    const out: DownstreamMcpTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 50; page++) {
      const res = await client.listTools(cursor ? { cursor } : undefined);
      const tools = Array.isArray(res.tools) ? res.tools : [];
      for (const t of tools) {
        if (typeof t?.name === "string" && t.name.length > 0) {
          out.push({
            name: t.name,
            ...(typeof t.description === "string"
              ? { description: t.description }
              : {}),
            ...(t.inputSchema && typeof t.inputSchema === "object"
              ? { inputSchema: t.inputSchema as Record<string, unknown> }
              : {}),
          });
        }
      }
      if (!res.nextCursor) break;
      cursor = res.nextCursor;
    }
    return out;
  }

  private async connectInternal(): Promise<void> {
    this.assertSessionOpen();
    if (this.connected && this.client) {
      return;
    }

    const transport = this.transportFactory
      ? this.transportFactory()
      : (this.injectedTransport ??
        new StdioClientTransport({
          command: this.command,
          args: this.args,
          env: this.env,
          stderr: "pipe",
        }));

    const client = new Client({
      name: "muaddib",
      version: "1.0.0-rc.3",
    });

    transport.onclose = () => {
      if (this.transport === transport) {
        this.connected = false;
        this.dispatchMode = null;
      }
    };

    try {
      await client.connect(transport);
      this.client = client;
      this.transport = transport;
      this.connected = true;
      try {
        const listed = await this.fetchToolsRaw(client);
        this.dispatchMode = detectDispatchModeFromToolNames(
          listed.map((t) => t.name),
        );
      } catch {
        // Fallback to direct mode if server does not expose tools/list.
        this.dispatchMode = "direct";
      }
    } catch (e) {
      const mapped = mapDownstreamError(e, "Failed to connect to Ghost Protocol");
      this.recordTerminalError(mapped, extractErrorDetails(e));
      this.connected = false;
      this.dispatchMode = null;
      this.client = null;
      this.transport = null;
      try {
        await transport.close();
      } catch {
        // Ignore cleanup failure after failed connect.
      }
      throw mapped;
    }
  }

  async connect(): Promise<void> {
    return this.enqueue(() => this.connectInternal());
  }

  private async executeReadToolOnce<T>(
    name: string,
    args: Record<string, unknown>,
  ): Promise<T> {
    this.assertSessionOpen();
    if (!this.connected || !this.client) {
      throw new BridgeError(
        "not_connected",
        "Downstream Ghost Protocol client is not connected.",
      );
    }

    let result: Awaited<ReturnType<Client["callTool"]>>;
    try {
      const callPayload =
        this.dispatchMode === "compact"
          ? { name: "call_command", arguments: { name, params: args } }
          : { name, arguments: args };
      result = await this.client.callTool(callPayload);
    } catch (e) {
      const mapped = mapDownstreamError(e, `Downstream call "${name}" failed`);
      this.recordTerminalError(mapped, extractErrorDetails(e));
      throw mapped;
    }

    const text = extractTextFromCallResult(result);

    if ("isError" in result && result.isError) {
      const raw = text ?? JSON.stringify(result);
      const mapped = mapDownstreamError(raw, `Downstream tool "${name}" refused`);
      this.recordTerminalError(mapped, extractErrorDetails(raw));
      throw mapped;
    }

    if (text !== null) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new BridgeError(
          "capability_unavailable",
          `Downstream tool "${name}" returned non-JSON output.`,
        );
      }

      const rec = asRecord(parsed);
      if (rec && "error" in rec && rec.error && Object.keys(rec).every((k) =>
        ["error", "code", "reason", "message"].includes(k),
      )) {
        const mapped = mapDownstreamError(rec, `Downstream tool "${name}" refused`);
        this.recordTerminalError(mapped, extractErrorDetails(rec));
        throw mapped;
      }

      return parsed as T;
    }

    if ("structuredContent" in result && result.structuredContent !== undefined) {
      return result.structuredContent as T;
    }

    throw new BridgeError(
      "capability_unavailable",
      `Downstream tool "${name}" returned an empty response.`,
    );
  }

  async callTool<T = unknown>(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    // Enforce the read-only trust boundary BEFORE touching queue or transport.
    assertAllowedDownstreamTool(name);

    return this.enqueue(async () => {
      try {
        if (!this.connected || !this.client) {
          if (this.apiDisabledMessage === null && this.sessionDeniedMessage === null && this.transportFactory) {
            await this.connectInternal();
          }
        }
        return await this.executeReadToolOnce<T>(name, args);
      } catch (e) {
        // On broken/closed pipe ("pipe to the client failed"), clear session latch,
        // reconnect once, and retry this read-only call once.
        if (isPipeClosedError(e) && this.apiDisabledMessage === null) {
          const canReconnect = Boolean(this.transportFactory || !this.injectedTransport);
          if (canReconnect) {
            await this.resetForPipeReconnect();
            await this.connectInternal();
            return await this.executeReadToolOnce<T>(name, args);
          }
        }
        throw e;
      }
    });
  }

  /**
   * Read-only MCP `tools/list` metadata discovery (handles pagination).
   * Never executes any game command or mutating operation.
   */
  async listTools(): Promise<DownstreamMcpTool[]> {
    return this.enqueue(async () => {
      const attempt = async () => {
        this.assertSessionOpen();
        if (!this.connected || !this.client) {
          throw new BridgeError(
            "not_connected",
            "Downstream Ghost Protocol client is not connected.",
          );
        }
        try {
          return await this.fetchToolsRaw(this.client);
        } catch (e) {
          const mapped = mapDownstreamError(e, "Downstream listTools failed");
          this.recordTerminalError(mapped, extractErrorDetails(e));
          throw mapped;
        }
      };

      try {
        return await attempt();
      } catch (e) {
        if (isPipeClosedError(e) && this.apiDisabledMessage === null) {
          const canReconnect = Boolean(this.transportFactory || !this.injectedTransport);
          if (canReconnect) {
            await this.resetForPipeReconnect();
            await this.connectInternal();
            return await attempt();
          }
        }
        throw e;
      }
    });
  }

  async close(): Promise<void> {
    await this.closeTransportOnly();
  }
}
