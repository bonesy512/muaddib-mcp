import crypto from "node:crypto";
import { execFile } from "node:child_process";
import {
  BridgeError,
  DownstreamClient,
  type DownstreamCaller,
  assertAllowedDownstreamTool,
  mapDownstreamError,
  resolveGhostProtocolPath,
} from "./downstream.js";
import { fixForDownstreamError } from "./doctor.js";
import {
  type JournalOptions,
  recordSessionEnd,
  recordSessionStart,
  recordWatchAlert,
} from "./journal.js";
import { ALERT_THRESHOLDS } from "./status.js";
import { getStrings, interpolate } from "./strings.js";

export const DEFAULT_WATCH_INTERVAL_SECONDS = 15;
export const FUEL_CRITICAL_MINUTES = 30;

export type WatchAlertCode =
  | "overheat"
  | "low_fuel_2h"
  | "low_fuel_30m"
  | "hull_drop"
  | "cargo_nearly_full";

export interface WatchAlert {
  code: WatchAlertCode;
  severity: "warning" | "critical";
  message: string;
}

export interface WatchSample {
  vitals: {
    hull_hp?: number | null;
    hull_damage?: number | null;
    fuel?: number | null;
    fuel_capacity?: number | null;
    fuel_burn_per_minute?: number | null;
    fuel_minutes_left?: number | null;
    cargo_used?: number | null;
    cargo_capacity?: number | null;
  };
  temperature: {
    internal?: number | null;
    external?: number | null;
    overheat_at?: number | null;
    state?: string | null;
  };
}

export interface WatchArgs {
  intervalSeconds: number;
  mock: boolean;
  notify: boolean;
}

export type WatchNotifyOutcome = "burnttoast" | "fallback" | "silent_error";

export interface WatchNotifyDeps {
  platform?: NodeJS.Platform;
  runBurntToast?: (title: string, body: string) => Promise<boolean>;
  writeRaw?: (chunk: string) => void;
}

export interface WatchOptions {
  intervalSeconds?: number;
  mock?: boolean;
  notify?: boolean;
  notifyDeps?: WatchNotifyDeps;
  notifier?: (alert: WatchAlert) => Promise<WatchNotifyOutcome | void> | WatchNotifyOutcome | void;
  binaryPath?: string;
  createDownstream?: (binaryPath: string) => DownstreamCaller;
  sampleSource?: () => Promise<WatchSample>;
  writeLine?: (line: string) => void;
  writeError?: (line: string) => void;
  now?: () => Date;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
  maxPolls?: number;
  journal?: JournalOptions;
}

export interface WatchResult {
  exitCode: number;
  polls: number;
  alerts: WatchAlert[];
  terminatedReason?: "completed" | "aborted" | "api_disabled" | "permission_denied" | "not_connected";
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function computeHullPercent(
  hullHp: number | null | undefined,
  hullDamage: number | null | undefined,
): number | null {
  if (typeof hullHp === "number" && hullHp > 0) {
    const damage = typeof hullDamage === "number" ? hullDamage : 0;
    const pct = ((hullHp - damage) / hullHp) * 100;
    return Math.max(0, Math.min(100, round1(pct)));
  }
  if (hullHp === 0) return 0;
  return null;
}

export function parseWatchArgs(args: readonly string[]): WatchArgs {
  let intervalSeconds = DEFAULT_WATCH_INTERVAL_SECONDS;
  let mock = false;
  let notify = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--mock") {
      mock = true;
    } else if (arg === "--notify") {
      notify = true;
    } else if (arg === "--interval") {
      const next = args[i + 1];
      if (next !== undefined) {
        const parsed = Number(next);
        if (Number.isFinite(parsed) && parsed > 0) {
          intervalSeconds = parsed;
        }
        i++;
      }
    } else if (arg.startsWith("--interval=")) {
      const parsed = Number(arg.slice("--interval=".length));
      if (Number.isFinite(parsed) && parsed > 0) {
        intervalSeconds = parsed;
      }
    }
  }

  return { intervalSeconds, mock, notify };
}

const BURNT_TOAST_SCRIPT = [
  "if (Get-Module -ListAvailable -Name BurntToast) {",
  "  Import-Module BurntToast -ErrorAction Stop;",
  "  New-BurntToastNotification -Text $env:MUADDIB_TOAST_TITLE, $env:MUADDIB_TOAST_BODY;",
  "  exit 0",
  "}",
  "exit 1",
].join(" ");

function defaultRunBurntToast(title: string, body: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      execFile(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          BURNT_TOAST_SCRIPT,
        ],
        {
          timeout: 5000,
          windowsHide: true,
          env: {
            ...process.env,
            MUADDIB_TOAST_TITLE: title,
            MUADDIB_TOAST_BODY: body,
          },
        },
        (err) => {
          resolve(!err);
        },
      );
    } catch {
      resolve(false);
    }
  });
}

function sanitizeTerminalTitle(text: string): string {
  return text.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 120);
}

/**
 * Opt-in critical alert notification (`watch --notify`).
 * Uses Windows PowerShell BurntToast when available; otherwise falls back to
 * console bell + ANSI terminal title flash. Failures are strictly silent.
 */
export async function sendCriticalNotification(
  alert: WatchAlert,
  deps: WatchNotifyDeps = {},
): Promise<WatchNotifyOutcome> {
  const platform = deps.platform ?? process.platform;
  const runBurntToast = deps.runBurntToast ?? defaultRunBurntToast;
  const writeRaw = deps.writeRaw ?? ((chunk: string) => {
    process.stdout.write(chunk);
  });

  const w = getStrings().watch;
  const title = interpolate(w.notifyTitle, { code: alert.code });
  const body = alert.message;

  if (platform === "win32") {
    try {
      const ok = await runBurntToast(title, body);
      if (ok) {
        return "burnttoast";
      }
    } catch {
      // Fall through silently to terminal beep + title flash fallback.
    }
  }

  try {
    const safeTitle = sanitizeTerminalTitle(`${title} — ${body}`);
    // Console bell (\x07) + OSC 0 terminal window title flash
    writeRaw(`\u0007\x1b]0;${safeTitle}\x07`);
    return "fallback";
  } catch {
    return "silent_error";
  }
}

/**
 * Edge-triggered threshold tracker for `watch`.
 * Alerts once per threshold crossing and re-arms automatically after recovery.
 */
export class WatchAlertTracker {
  private heatAlerted = false;
  private fuelState: "ok" | "under_2h" | "under_30m" = "ok";
  private lastHullPercent: number | null = null;
  private cargoAlerted = false;

  evaluate(sample: WatchSample): WatchAlert[] {
    const aStrings = getStrings().watch.alerts;
    const alerts: WatchAlert[] = [];

    // 1. Heat over overheat_at_k
    const temp = sample.temperature ?? {};
    const overheatAt =
      typeof temp.overheat_at === "number" && temp.overheat_at > 0
        ? temp.overheat_at
        : ALERT_THRESHOLDS.defaultOverheatK;
    const internal =
      typeof temp.internal === "number" && Number.isFinite(temp.internal)
        ? temp.internal
        : null;
    const tempState = (temp.state ?? "").toLowerCase();
    const isOverheated =
      (internal !== null && internal > overheatAt) ||
      tempState === "overheated" ||
      tempState === "critical";

    if (isOverheated && !this.heatAlerted) {
      const severity =
        tempState === "critical" || (internal !== null && internal >= 1500)
          ? "critical"
          : "warning";
      alerts.push({
        code: "overheat",
        severity,
        message:
          internal !== null
            ? interpolate(aStrings.overheatTemp, {
                internal: round1(internal),
                overheatAt,
              })
            : interpolate(aStrings.overheatState, { state: temp.state ?? "" }),
      });
      this.heatAlerted = true;
    } else if (!isOverheated && this.heatAlerted) {
      this.heatAlerted = false;
    }

    // 2. Fuel under 2h, then under 30min (re-arms on refuel)
    const vitals = sample.vitals ?? {};
    const mins =
      typeof vitals.fuel_minutes_left === "number" &&
      Number.isFinite(vitals.fuel_minutes_left)
        ? vitals.fuel_minutes_left
        : null;
    const fuelCurrent =
      typeof vitals.fuel === "number" && Number.isFinite(vitals.fuel)
        ? vitals.fuel
        : null;
    const fuelCap =
      typeof vitals.fuel_capacity === "number" &&
      Number.isFinite(vitals.fuel_capacity)
        ? vitals.fuel_capacity
        : null;

    let nextFuelState: "ok" | "under_2h" | "under_30m" = "ok";
    if (mins !== null) {
      if (mins < FUEL_CRITICAL_MINUTES) {
        nextFuelState = "under_30m";
      } else if (mins < ALERT_THRESHOLDS.fuelMinMinutes) {
        nextFuelState = "under_2h";
      }
    } else if (fuelCurrent !== null && fuelCap !== null && fuelCap > 0 && fuelCurrent <= 0) {
      nextFuelState = "under_30m";
    }

    if (nextFuelState === "under_30m" && this.fuelState !== "under_30m") {
      alerts.push({
        code: "low_fuel_30m",
        severity: "critical",
        message:
          mins !== null
            ? interpolate(aStrings.fuelCriticalMins, { mins: Math.round(mins) })
            : aStrings.fuelCriticalDepleted,
      });
    } else if (nextFuelState === "under_2h" && this.fuelState === "ok") {
      const hours = mins !== null ? round1(mins / 60) : 0;
      alerts.push({
        code: "low_fuel_2h",
        severity: "warning",
        message: interpolate(aStrings.fuelLow2h, {
          hours,
          mins: mins !== null ? Math.round(mins) : 0,
        }),
      });
    }
    this.fuelState = nextFuelState;

    // 3. Hull drops (fires once per drop, stays silent while steady, re-arms on repair)
    const hullPct = computeHullPercent(vitals.hull_hp, vitals.hull_damage);
    if (hullPct !== null) {
      if (this.lastHullPercent !== null && hullPct < this.lastHullPercent) {
        const drop = round1(this.lastHullPercent - hullPct);
        alerts.push({
          code: "hull_drop",
          severity: hullPct < ALERT_THRESHOLDS.hullMinPercent ? "critical" : "warning",
          message: interpolate(aStrings.hullDrop, {
            prev: this.lastHullPercent,
            current: hullPct,
            drop,
          }),
        });
      }
      this.lastHullPercent = hullPct;
    }

    // 4. Cargo over 90%
    const used =
      typeof vitals.cargo_used === "number" && Number.isFinite(vitals.cargo_used)
        ? vitals.cargo_used
        : null;
    const cap =
      typeof vitals.cargo_capacity === "number" &&
      Number.isFinite(vitals.cargo_capacity)
        ? vitals.cargo_capacity
        : null;

    if (used !== null && cap !== null && cap > 0) {
      const fillPct = (used / cap) * 100;
      const isOver90 = fillPct > ALERT_THRESHOLDS.cargoMaxPercent;
      if (isOver90 && !this.cargoAlerted) {
        alerts.push({
          code: "cargo_nearly_full",
          severity: fillPct >= 98 ? "critical" : "warning",
          message: interpolate(aStrings.cargoNearlyFull, {
            fillPct: round1(fillPct),
            used: round1(used),
            cap: round1(cap),
          }),
        });
        this.cargoAlerted = true;
      } else if (!isOver90 && this.cargoAlerted) {
        this.cargoAlerted = false;
      }
    }

    return alerts;
  }
}

/**
 * Deterministic mock heat ramp so users can preview watch alerts without the game.
 * Steps: 340 K -> 440 K -> 525 K (fires overheat) -> 610 K (silent) -> 420 K (cools & re-arms).
 */
export function createMockWatchSource(): () => Promise<WatchSample> {
  const ramp: ReadonlyArray<{ internal: number; external: number; state: string }> = [
    { internal: 340, external: 330, state: "nominal" },
    { internal: 440, external: 430, state: "nominal" },
    { internal: 525, external: 515, state: "overheated" },
    { internal: 610, external: 600, state: "overheated" },
    { internal: 420, external: 410, state: "nominal" },
  ];
  let step = 0;

  return async () => {
    const point = ramp[step % ramp.length];
    step++;
    return {
      vitals: {
        hull_hp: 2100,
        hull_damage: 0,
        fuel: 420,
        fuel_capacity: 600,
        fuel_minutes_left: 200,
        cargo_used: 18.4,
        cargo_capacity: 60,
      },
      temperature: {
        internal: point.internal,
        external: point.external,
        overheat_at: 500,
        state: point.state,
      },
    };
  };
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function formatAlertLine(timestamp: string, alert: WatchAlert): string {
  return `[${timestamp}] [${alert.severity.toUpperCase()}] [${alert.code}] ${alert.message}`;
}

export async function runWatch(options: WatchOptions = {}): Promise<WatchResult> {
  const intervalSeconds =
    options.intervalSeconds ?? DEFAULT_WATCH_INTERVAL_SECONDS;
  const isMock = Boolean(options.mock);
  const notifyEnabled = Boolean(options.notify);
  const notifier =
    options.notifier ??
    ((alert: WatchAlert) => sendCriticalNotification(alert, options.notifyDeps));
  const binaryPath = resolveGhostProtocolPath(options.binaryPath);
  const writeLine = options.writeLine ?? ((line: string) => console.log(line));
  const writeError =
    options.writeError ?? ((line: string) => console.error(line));
  const now = options.now ?? (() => new Date());
  const sleep = options.sleep ?? abortableSleep;
  const signal = options.signal;
  const maxPolls = options.maxPolls;

  const tracker = new WatchAlertTracker();
  const emittedAlerts: WatchAlert[] = [];
  let polls = 0;

  const w = getStrings().watch;
  let downstream: DownstreamCaller | null = null;
  let fetchSample: () => Promise<WatchSample>;

  if (options.sampleSource) {
    fetchSample = options.sampleSource;
  } else if (isMock) {
    fetchSample = createMockWatchSource();
  } else {
    const createDownstream =
      options.createDownstream ??
      ((p: string) => new DownstreamClient({ command: p }));
    downstream = createDownstream(binaryPath);

    try {
      await downstream.connect();
    } catch (e) {
      const mapped = mapDownstreamError(e);
      writeError(
        interpolate(w.connectError, {
          timestamp: now().toISOString(),
          code: mapped.code,
          message: mapped.message,
        }),
      );
      writeError(
        interpolate(w.fixLine, { fix: fixForDownstreamError(mapped, binaryPath) }),
      );
      await downstream.close?.();
      return {
        exitCode: 1,
        polls: 0,
        alerts: [],
        terminatedReason:
          mapped.code === "api_disabled" || mapped.code === "permission_denied"
            ? mapped.code
            : "not_connected",
      };
    }

    const activeDownstream = downstream;
    fetchSample = async () => {
      assertAllowedDownstreamTool("get_vitals");
      assertAllowedDownstreamTool("get_temperature");
      const [vitals, temperature] = await Promise.all([
        activeDownstream.callTool<WatchSample["vitals"]>("get_vitals"),
        activeDownstream.callTool<WatchSample["temperature"]>("get_temperature"),
      ]);
      return { vitals, temperature };
    };
  }

  const sessionId = `watch-${crypto.randomUUID().slice(0, 8)}`;
  const startedAtMs = now().getTime();
  const modeLabel: "live" | "mock" = isMock ? "mock" : "live";
  let lastFuelBurnPerMin: number | null = null;
  let endReason: string = "completed";

  recordSessionStart("watch", modeLabel, sessionId, {
    ...options.journal,
    now,
  });

  writeLine(
    interpolate(w.started, {
      timestamp: now().toISOString(),
      mode: modeLabel,
      intervalSeconds,
      notifySuffix: notifyEnabled ? w.startedNotifySuffix : "",
    }),
  );

  let lastTransientError: string | null = null;

  try {
    while (!signal?.aborted) {
      if (maxPolls !== undefined && polls >= maxPolls) {
        endReason = "completed";
        return {
          exitCode: 0,
          polls,
          alerts: emittedAlerts,
          terminatedReason: "completed",
        };
      }

      polls++;
      try {
        const sample = await fetchSample();
        lastTransientError = null;
        if (
          typeof sample.vitals?.fuel_burn_per_minute === "number" &&
          Number.isFinite(sample.vitals.fuel_burn_per_minute)
        ) {
          lastFuelBurnPerMin = sample.vitals.fuel_burn_per_minute;
        }
        const alerts = tracker.evaluate(sample);
        if (alerts.length > 0) {
          recordWatchAlert(
            sample,
            alerts,
            modeLabel,
            { ...options.journal, now },
          );
        }
        for (const alert of alerts) {
          emittedAlerts.push(alert);
          writeLine(formatAlertLine(now().toISOString(), alert));
          if (notifyEnabled && alert.severity === "critical") {
            try {
              await notifier(alert);
            } catch {
              // Notification failures must remain strictly silent.
            }
          }
        }
      } catch (e) {
        const mapped = mapDownstreamError(e);
        if (
          mapped.code === "api_disabled" ||
          mapped.code === "permission_denied"
        ) {
          endReason = mapped.code;
          writeError(
            interpolate(w.terminalStopped, {
              timestamp: now().toISOString(),
              code: mapped.code,
              message: mapped.message,
            }),
          );
          writeError(
            interpolate(w.fixLine, {
              fix: fixForDownstreamError(mapped, binaryPath),
            }),
          );
          return {
            exitCode: 1,
            polls,
            alerts: emittedAlerts,
            terminatedReason: mapped.code,
          };
        }

        const key = `${mapped.code}:${mapped.message}`;
        if (key !== lastTransientError) {
          lastTransientError = key;
          writeError(
            interpolate(w.pollSkipped, {
              timestamp: now().toISOString(),
              code: mapped.code,
              message: mapped.message,
            }),
          );
        }
      }

      if (signal?.aborted) break;
      if (maxPolls !== undefined && polls >= maxPolls) {
        endReason = "completed";
        return {
          exitCode: 0,
          polls,
          alerts: emittedAlerts,
          terminatedReason: "completed",
        };
      }

      await sleep(intervalSeconds * 1000, signal);
    }

    endReason = "aborted";
    writeLine(interpolate(w.stopped, { timestamp: now().toISOString() }));
    return {
      exitCode: 0,
      polls,
      alerts: emittedAlerts,
      terminatedReason: "aborted",
    };
  } finally {
    const durationSec = Math.max(0, Math.round((now().getTime() - startedAtMs) / 1000));
    recordSessionEnd(
      "watch",
      modeLabel,
      sessionId,
      durationSec,
      {
        polls,
        alerts_count: emittedAlerts.length,
        reason: endReason,
        fuel_burn_per_minute: lastFuelBurnPerMin,
      },
      { ...options.journal, now },
    );
    await downstream?.close?.();
  }
}
