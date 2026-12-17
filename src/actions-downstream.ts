import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  BridgeError,
  type DownstreamCaller,
  type DownstreamDispatchMode,
  detectDispatchModeFromToolNames,
  isPipeClosedError,
  mapDownstreamError,
  resolveGhostProtocolPath,
} from "./downstream.js";

export const ACTIONS_ENABLED_ENV = "MUADDIB_ACTIONS";
export const ACTION_PROGRAM_ENV = "MUADDIB_ACTION_PROGRAM";
export const FUEL_RESERVE_MINUTES_ENV = "MUADDIB_FUEL_RESERVE_MIN";
export const DEFAULT_ACTION_PROGRAM = "muaddib-actions";
export const DEFAULT_FUEL_RESERVE_MINUTES = 30;

/**
 * Permitted Ghost Protocol scopes for v2 action pairing (`muaddib-actions`).
 * Wallet, combat, fleet, social, build, nav, cargo, character, ui, and player
 * are NEVER requested in v2.
 */
export const ALLOWED_V2_ACTION_SCOPES = Object.freeze([
  "industry",
  "ship",
] as const);

export const FORBIDDEN_V2_SCOPES = Object.freeze([
  "wallet",
  "combat",
  "fleet",
  "social",
  "build",
] as const);

/**
 * Permanently banned destructive commands. These can NEVER be added to either
 * the read-only allowlist or ACTION_ALLOWLIST and are explicitly rejected first.
 */
export const PERMANENTLY_BANNED_TOOLS = Object.freeze([
  "self_destruct",
  "jettison",
  "delete_crown",
  "sever_connection",
] as const);

export type PermanentlyBannedTool = (typeof PERMANENTLY_BANNED_TOOLS)[number];

/**
 * Frozen v2 mutating action allowlist — completely separate from the 19-tool
 * read-only DOWNSTREAM_ALLOWLIST.
 *
 * Scope breakdown (verified against docs/official-tools.md):
 * - industry: start_job, collect_output, stop_job (for `craft`)
 * - ship:     set_module_online, activate_module (for `raise_shield`)
 *
 * Mining commands (start_mining, stop_mining, aim_mining) are intentionally
 * EXCLUDED because EF Helper-style beam-collision and turret-heat stops cannot
 * be observed inside Muad'Dib's frozen 19-tool read-only allowlist.
 */
export const ACTION_ALLOWLIST = Object.freeze([
  "activate_module",
  "collect_output",
  "set_module_online",
  "start_job",
  "stop_job",
] as const);

export type AllowedActionTool = (typeof ACTION_ALLOWLIST)[number];

const BANNED_SET: ReadonlySet<string> = new Set(PERMANENTLY_BANNED_TOOLS);
const ACTION_ALLOWLIST_SET: ReadonlySet<string> = new Set(ACTION_ALLOWLIST);

export interface ActionsGateOptions {
  enabled?: boolean;
  env?: NodeJS.ProcessEnv;
}

/**
 * Action tools are opt-in and OFF by default.
 * Enabled only when MUADDIB_ACTIONS=1 (or explicitly overridden in options).
 */
export function isActionsEnabled(options: ActionsGateOptions = {}): boolean {
  if (typeof options.enabled === "boolean") {
    return options.enabled;
  }
  const env = options.env ?? process.env;
  const raw = env[ACTIONS_ENABLED_ENV];
  return typeof raw === "string" && raw.trim() === "1";
}

export function resolveActionProgramName(
  override?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (override && override.trim()) {
    return override.trim();
  }
  const fromEnv = env[ACTION_PROGRAM_ENV]?.trim();
  return fromEnv ? fromEnv : DEFAULT_ACTION_PROGRAM;
}

export function buildActionGhostProtocolArgs(
  program?: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  return ["--program", resolveActionProgramName(program, env), "mcp"];
}

export function resolveFuelReserveMinutes(
  override?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (typeof override === "number" && Number.isFinite(override) && override >= 0) {
    return override;
  }
  const raw = env[FUEL_RESERVE_MINUTES_ENV]?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  return DEFAULT_FUEL_RESERVE_MINUTES;
}

export function isPermanentlyBannedTool(
  name: string,
): name is PermanentlyBannedTool {
  return BANNED_SET.has(name);
}

export function isAllowedActionTool(name: string): name is AllowedActionTool {
  return !BANNED_SET.has(name) && ACTION_ALLOWLIST_SET.has(name);
}

/**
 * Enforces permanent bans first, then ACTION_ALLOWLIST.
 * Throws BridgeError("permission_denied", ..., retryable: false) on any block.
 */
export function assertAllowedActionTool(
  name: string,
): asserts name is AllowedActionTool {
  if (isPermanentlyBannedTool(name)) {
    throw new BridgeError(
      "permission_denied",
      `Downstream tool "${name}" is permanently banned by Muad'Dib v2 safety policy.`,
    );
  }
  if (!ACTION_ALLOWLIST_SET.has(name)) {
    throw new BridgeError(
      "permission_denied",
      `Downstream action tool "${name}" is blocked by ACTION_ALLOWLIST.`,
    );
  }
}

export interface ActionCaller {
  connect(): Promise<void>;
  callActionTool<T = unknown>(
    name: string,
    args?: Record<string, unknown>,
  ): Promise<T>;
  /** Read-only probe on the action pairing (used solely by doctor). */
  probeActionPairing?<T = unknown>(
    readTool: "available_commands" | "list_objectives",
    args?: Record<string, unknown>,
  ): Promise<T>;
  /** Cached dispatch mode detected on connect ("direct" | "compact" | null). */
  getDispatchMode?(): DownstreamDispatchMode | null;
  close?(): Promise<void>;
}

export interface ActionDownstreamClientOptions {
  command?: string;
  program?: string;
  args?: readonly string[];
  env?: Record<string, string>;
  /** Optional transport override (e.g. InMemoryTransport in tests). */
  transport?: Transport;
  /** Optional transport factory used on initial connect and safe pre-dispatch reconnect (tests). */
  transportFactory?: () => Transport;
}

function extractTextFromResult(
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

/**
 * Separate downstream MCP client spawned under `--program muaddib-actions`
 * (never shares pairing credentials with the read-only `muaddib` client).
 * Every mutating call is strictly gated by `assertAllowedActionTool`.
 */
export class ActionDownstreamClient implements ActionCaller {
  private readonly command: string;
  private readonly args: string[];
  private readonly env?: Record<string, string>;
  private readonly injectedTransport?: Transport;
  private readonly transportFactory?: () => Transport;

  private client: Client | null = null;
  private transport: Transport | null = null;
  private connected = false;
  private dispatchMode: DownstreamDispatchMode | null = null;
  private terminalError: BridgeError | null = null;
  private callQueue: Promise<void> = Promise.resolve();

  constructor(options: ActionDownstreamClientOptions = {}) {
    this.command = resolveGhostProtocolPath(options.command);
    this.args = options.args
      ? [...options.args]
      : buildActionGhostProtocolArgs(options.program, options.env ?? process.env);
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

  /** Serializes all action RPCs FIFO on this client so calls cannot interleave. */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.callQueue.then(fn, fn);
    this.callQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private assertOpen(): void {
    if (this.terminalError) {
      throw this.terminalError;
    }
  }

  private maybeLatch(err: BridgeError): void {
    if (err.code === "api_disabled" || err.code === "permission_denied") {
      // Pairing denial, scope denial, or server kill-switch ends retrying immediately.
      if (!/scope_denied/i.test(err.message)) {
        this.terminalError = err;
        this.connected = false;
      }
    }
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
        // Ignore close errors.
      }
    }
    if (transport) {
      try {
        await transport.close();
      } catch {
        // Ignore close errors.
      }
    }
  }

  /** Clears stale non-kill-switch latch & transport state before a single pipe reconnect. */
  private async resetForPipeReconnect(): Promise<void> {
    if (this.terminalError && this.terminalError.code !== "api_disabled") {
      this.terminalError = null;
    }
    await this.closeTransportOnly();
  }

  private async connectInternal(): Promise<void> {
    this.assertOpen();
    if (this.connected && this.client) return;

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
      name: "muaddib-actions",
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
        const toolNames: string[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < 50; page++) {
          const res = await client.listTools(cursor ? { cursor } : undefined);
          const tools = Array.isArray(res.tools) ? res.tools : [];
          for (const t of tools) {
            if (typeof t?.name === "string" && t.name.length > 0) {
              toolNames.push(t.name);
            }
          }
          if (!res.nextCursor) break;
          cursor = res.nextCursor;
        }
        this.dispatchMode = detectDispatchModeFromToolNames(toolNames);
      } catch {
        // Fallback to direct mode if server does not expose tools/list.
        this.dispatchMode = "direct";
      }
    } catch (e) {
      const mapped = mapDownstreamError(
        e,
        "Failed to connect to Ghost Protocol action pairing (muaddib-actions)",
      );
      this.maybeLatch(mapped);
      this.connected = false;
      this.dispatchMode = null;
      this.client = null;
      this.transport = null;
      try {
        await transport.close();
      } catch {
        // Ignore cleanup failure.
      }
      throw mapped;
    }
  }

  async connect(): Promise<void> {
    return this.enqueue(() => this.connectInternal());
  }

  private async dispatchOnce<T>(
    name: string,
    args: Record<string, unknown>,
    isMutating: boolean,
  ): Promise<T> {
    if (!this.connected || !this.client) {
      throw new BridgeError(
        "not_connected",
        "Action downstream client (muaddib-actions) is not connected.",
        { dispatched: false },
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
      const mapped = mapDownstreamError(e, `Action call "${name}" failed`);
      if (isMutating && isPipeClosedError(e)) {
        await this.resetForPipeReconnect();
        throw new BridgeError(
          "not_connected",
          `Downstream pipe closed after "${name}" was dispatched — outcome is unknown; refusing to retry to prevent double-execution. (${mapped.message})`,
          { dispatched: true, outcomeUnknown: true },
        );
      }
      this.maybeLatch(mapped);
      throw mapped;
    }

    const text = extractTextFromResult(result);
    if ("isError" in result && result.isError) {
      const raw = text ?? JSON.stringify(result);
      const mapped = mapDownstreamError(raw, `Action tool "${name}" refused`);
      if (isMutating && isPipeClosedError(raw)) {
        await this.resetForPipeReconnect();
        throw new BridgeError(
          "not_connected",
          `Downstream pipe closed after "${name}" was dispatched — outcome is unknown; refusing to retry to prevent double-execution. (${mapped.message})`,
          { dispatched: true, outcomeUnknown: true },
        );
      }
      this.maybeLatch(mapped);
      throw mapped;
    }

    if (text !== null) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new BridgeError(
          "capability_unavailable",
          `Action tool "${name}" returned non-JSON output.`,
        );
      }

      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        const hasExplicitError =
          Boolean(rec.error) ||
          Boolean(rec.game_error) ||
          rec.started === false ||
          rec.ok === false;
        const refusalReasons = new Set([
          "not_started",
          "no_run",
          "too_many_runs",
          "missing_input",
          "not_an_input",
          "busy",
          "offline",
          "no_ship",
          "unknown_module",
          "unknown_recipe",
          "nothing_made",
          "no_job",
          "not_finished",
          "refused",
        ]);
        const hasRefusalReason =
          typeof rec.reason === "string" &&
          refusalReasons.has(rec.reason.toLowerCase()) &&
          rec.started !== true &&
          !(typeof rec.runs === "number" && rec.runs > 0);
        if (hasExplicitError || hasRefusalReason) {
          const mapped = mapDownstreamError(rec, `Action tool "${name}" refused`);
          if (isMutating && isPipeClosedError(rec)) {
            await this.resetForPipeReconnect();
            throw new BridgeError(
              "not_connected",
              `Downstream pipe closed after "${name}" was dispatched — outcome is unknown; refusing to retry to prevent double-execution. (${mapped.message})`,
              { dispatched: true, outcomeUnknown: true },
            );
          }
          this.maybeLatch(mapped);
          throw mapped;
        }
      }

      return parsed as T;
    }

    if ("structuredContent" in result && result.structuredContent !== undefined) {
      return result.structuredContent as T;
    }

    throw new BridgeError(
      "capability_unavailable",
      `Action tool "${name}" returned an empty response.`,
    );
  }

  private async invokeRaw<T>(
    name: string,
    args: Record<string, unknown>,
    options: { isMutating: boolean },
  ): Promise<T> {
    return this.enqueue(async () => {
      this.assertOpen();
      const canReconnect = Boolean(this.transportFactory || !this.injectedTransport);

      // Ensure connected BEFORE dispatching: if pipe drops before dispatch, safe to reconnect once.
      if (!this.connected || !this.client) {
        try {
          await this.connectInternal();
        } catch (e) {
          if (
            isPipeClosedError(e) &&
            canReconnect &&
            this.terminalError?.code !== "api_disabled"
          ) {
            await this.resetForPipeReconnect();
            await this.connectInternal();
          } else {
            throw e;
          }
        }
      }

      if (!options.isMutating) {
        // Read-only probe: safe to reconnect once and retry once on pipe closed.
        try {
          return await this.dispatchOnce<T>(name, args, false);
        } catch (e) {
          if (
            isPipeClosedError(e) &&
            canReconnect &&
            this.terminalError?.code !== "api_disabled"
          ) {
            await this.resetForPipeReconnect();
            await this.connectInternal();
            return await this.dispatchOnce<T>(name, args, false);
          }
          throw e;
        }
      }

      // Mutating action: NEVER retry after dispatch — outcomeUnknown is reported instead.
      return await this.dispatchOnce<T>(name, args, true);
    });
  }

  async callActionTool<T = unknown>(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    assertAllowedActionTool(name);
    return this.invokeRaw<T>(name, args, { isMutating: true });
  }

  async probeActionPairing<T = unknown>(
    readTool: "available_commands" | "list_objectives",
    args: Record<string, unknown> = {},
  ): Promise<T> {
    if (readTool !== "available_commands" && readTool !== "list_objectives") {
      throw new BridgeError(
        "permission_denied",
        `Probe tool "${readTool}" is not allowed on action pairing probe.`,
      );
    }
    return this.invokeRaw<T>(readTool, args, { isMutating: false });
  }

  async close(): Promise<void> {
    await this.closeTransportOnly();
  }
}

/**
 * Offline mock action caller for `--mock --actions` testing without spawning
 * ghostprotocol.exe. Still enforces `assertAllowedActionTool` strictly.
 */
export class MockActionCaller implements ActionCaller {
  async connect(): Promise<void> {}
  async close(): Promise<void> {}
  getDispatchMode(): DownstreamDispatchMode {
    return "direct";
  }

  async callActionTool<T = unknown>(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    assertAllowedActionTool(name);
    switch (name) {
      case "start_job":
        return {
          started: true,
          module_id: args.module_id,
          recipe_id: args.recipe_id,
          runs: args.runs ?? 1,
          mock: true,
        } as T;
      case "collect_output":
        return {
          collected: true,
          module_id: args.module_id,
          items: [],
          mock: true,
        } as T;
      case "stop_job":
        return {
          stopped: true,
          module_id: args.module_id,
          mock: true,
        } as T;
      case "set_module_online":
        return {
          module_id: args.module_id,
          online: args.online !== false,
          changed: true,
          mock: true,
        } as T;
      case "activate_module":
        return {
          module_id: args.module_id,
          active: true,
          mock: true,
        } as T;
      default:
        throw new BridgeError(
          "permission_denied",
          `Blocked mock action "${name}".`,
        );
    }
  }
}

/** Helper adapter for doctor/tests accepting a DownstreamCaller-compatible mock. */
export type ActionDownstreamFactory = (binaryPath: string, program: string) => ActionCaller;
export type { DownstreamCaller };
