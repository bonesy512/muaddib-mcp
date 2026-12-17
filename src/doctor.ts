import fs from "node:fs";
import {
  ACTIONS_ENABLED_ENV,
  ActionDownstreamClient,
  type ActionCaller,
  isActionsEnabled,
  resolveActionProgramName,
} from "./actions-downstream.js";
import {
  BridgeError,
  DownstreamClient,
  type DownstreamCaller,
  type DownstreamDispatchMode,
  LEGACY_PROGRAM_NAME,
  MUADDIB_PROGRAM_ENV,
  assertAllowedDownstreamTool,
  mapDownstreamError,
  resolveGhostProtocolPath,
  resolveProgramName,
} from "./downstream.js";
import {
  type JournalOptions,
  type JournalStatus,
  getJournalStatus,
} from "./journal.js";
import {
  type PluginLoadOptions,
  type PluginStatusSummary,
  inspectPlugins,
} from "./plugin.js";
import { getStrings, interpolate } from "./strings.js";

export type DoctorCheckId =
  | "binary_exists"
  | "client_and_character"
  | "observe_scope"
  | "ship_boarded";

export interface DoctorCheck {
  id: DoctorCheckId;
  label: string;
  passed: boolean;
  detail: string;
  fix?: string;
}

export interface ActionPairingStatus {
  enabled: boolean;
  program: string;
  checked: boolean;
  paired: boolean | null;
  dispatch_mode: DownstreamDispatchMode | null;
  detail: string;
  fix?: string;
}

export interface DoctorActionOptions {
  enabled?: boolean;
  env?: NodeJS.ProcessEnv;
  program?: string;
  createActionClient?: (binaryPath: string, program: string) => ActionCaller;
}

export interface DoctorReport {
  ok: boolean;
  binary_path: string;
  dispatch_mode: DownstreamDispatchMode | null;
  checks: DoctorCheck[];
  journal: JournalStatus;
  plugins: PluginStatusSummary;
  actions: ActionPairingStatus;
}

export interface DoctorOptions {
  binaryPath?: string;
  program?: string;
  env?: NodeJS.ProcessEnv;
  fileExists?: (path: string) => boolean;
  createDownstream?: (binaryPath: string) => DownstreamCaller;
  journal?: JournalOptions;
  plugins?: PluginLoadOptions;
  actions?: DoctorActionOptions;
}

interface AvailableCommandsResponse {
  situation?: {
    not_in_game?: boolean;
    ship?: boolean;
    death_screen?: boolean;
    system_loaded?: boolean;
  };
}

interface VitalsProbeResponse {
  hull_hp?: number | null;
  hull_damage?: number | null;
}

export function buildPairCommand(
  binaryPath: string,
  program?: string,
  env?: NodeJS.ProcessEnv,
): string {
  const programName = resolveProgramName(program, env);
  return `"${binaryPath}" --program ${programName} pair --scopes observe`;
}

export function fixForDownstreamError(
  err: BridgeError,
  binaryPath: string,
  program?: string,
  env?: NodeJS.ProcessEnv,
): string {
  const s = getStrings(undefined, env).doctor.fixes;
  const msg = err.message.toLowerCase();

  if (err.code === "api_disabled") {
    return s.apiDisabled;
  }

  if (err.code === "permission_denied") {
    const pairCmd = buildPairCommand(binaryPath, program, env);
    return interpolate(s.permissionDenied, {
      pairCmd,
      legacyProgram: LEGACY_PROGRAM_NAME,
      programEnv: MUADDIB_PROGRAM_ENV,
    });
  }

  if (
    err.code === "not_connected" ||
    /\b(no_client|pipe_error|disconnected|no_character|not_in_game)\b/.test(msg)
  ) {
    return s.notConnected;
  }

  if (/\b(no_ship|ship_not_loaded)\b/.test(msg)) {
    return s.noShip;
  }

  return s.fallback;
}

async function callAllowlisted<T>(
  downstream: DownstreamCaller,
  toolName: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  assertAllowedDownstreamTool(toolName);
  return downstream.callTool<T>(toolName, args);
}

/**
 * Runs read-only diagnostic checks in order:
 * 1. ghostprotocol.exe exists at GHOSTPROTOCOL_PATH or default path
 * 2. game client running and character registered (available_commands)
 * 3. program paired with observe scope (list_objectives)
 * 4. ship boarded (get_vitals)
 *
 * Never calls any mutating tool.
 */
async function inspectActionPairing(
  binaryPath: string,
  binaryExists: boolean,
  options: DoctorActionOptions = {},
): Promise<ActionPairingStatus> {
  const env = options.env ?? process.env;
  const info = getStrings(undefined, env).doctor.info;
  const enabled = isActionsEnabled({ enabled: options.enabled, env });
  const program = resolveActionProgramName(options.program, env);

  if (!enabled) {
    return {
      enabled: false,
      program,
      checked: false,
      paired: null,
      dispatch_mode: null,
      detail: interpolate(info.actionDisabled, { envVar: ACTIONS_ENABLED_ENV }),
    };
  }

  if (!binaryExists) {
    return {
      enabled: true,
      program,
      checked: false,
      paired: false,
      dispatch_mode: null,
      detail: interpolate(info.actionSkippedBinary, { envVar: ACTIONS_ENABLED_ENV }),
      fix: info.actionSkippedBinaryFix,
    };
  }

  const createActionClient =
    options.createActionClient ??
    ((p: string, prog: string) =>
      new ActionDownstreamClient({ command: p, program: prog }));
  const actionClient = createActionClient(binaryPath, program);

  let actionDispatchMode: DownstreamDispatchMode | null = null;
  try {
    await actionClient.connect();
    actionDispatchMode = actionClient.getDispatchMode?.() ?? null;
    if (typeof actionClient.probeActionPairing === "function") {
      await actionClient.probeActionPairing("available_commands", {
        only_available: true,
      });
    }
    return {
      enabled: true,
      program,
      checked: true,
      paired: true,
      dispatch_mode: actionDispatchMode,
      detail: interpolate(info.actionProbePassed, {
        envVar: ACTIONS_ENABLED_ENV,
        program,
      }),
    };
  } catch (e) {
    const mapped = mapDownstreamError(e);
    const pairCmd = `"${binaryPath}" --program ${program} pair --scopes observe,industry,ship`;
    return {
      enabled: true,
      program,
      checked: true,
      paired: false,
      dispatch_mode: actionDispatchMode ?? actionClient.getDispatchMode?.() ?? null,
      detail: interpolate(info.actionProbeFailed, {
        envVar: ACTIONS_ENABLED_ENV,
        program,
        code: mapped.code,
        message: mapped.message,
      }),
      fix:
        mapped.code === "permission_denied"
          ? interpolate(info.actionNotPairedFix, { pairCmd })
          : fixForDownstreamError(mapped, binaryPath, program, env),
    };
  } finally {
    await actionClient.close?.();
  }
}

export async function runDoctor(
  options: DoctorOptions = {},
): Promise<DoctorReport> {
  const binaryPath = resolveGhostProtocolPath(options.binaryPath);
  const programName = resolveProgramName(options.program, options.env);
  const fileExists = options.fileExists ?? ((p: string) => fs.existsSync(p));
  const createDownstream =
    options.createDownstream ??
    ((p: string) => new DownstreamClient({ command: p, program: programName }));
  const journal = getJournalStatus(options.journal);
  const plugins = await inspectPlugins(options.plugins);
  const binaryExists = fileExists(binaryPath);
  const actions = await inspectActionPairing(
    binaryPath,
    binaryExists,
    options.actions ?? (options.env ? { env: options.env } : undefined),
  );

  const dChecks = getStrings(undefined, options.env).doctor.checks;
  const checks: DoctorCheck[] = [];

  // Check 1: ghostprotocol.exe exists
  if (!binaryExists) {
    checks.push({
      id: "binary_exists",
      label: dChecks.binaryLabel,
      passed: false,
      detail: interpolate(dChecks.binaryMissingDetail, { binaryPath }),
      fix: dChecks.binaryMissingFix,
    });
    return {
      ok: false,
      binary_path: binaryPath,
      dispatch_mode: null,
      checks,
      journal,
      plugins,
      actions,
    };
  }

  checks.push({
    id: "binary_exists",
    label: dChecks.binaryLabel,
    passed: true,
    detail: interpolate(dChecks.binaryFoundDetail, { binaryPath }),
  });

  const downstream = createDownstream(binaryPath);
  let dispatchMode: DownstreamDispatchMode | null = null;

  try {
    // Check 2: game client running and character registered
    let avail: AvailableCommandsResponse | null = null;
    let pairingOrApiFailure: BridgeError | null = null;

    try {
      await downstream.connect();
      dispatchMode = downstream.getDispatchMode?.() ?? null;
      avail = await callAllowlisted<AvailableCommandsResponse>(
        downstream,
        "available_commands",
        { only_available: true },
      );
    } catch (e) {
      dispatchMode = dispatchMode ?? downstream.getDispatchMode?.() ?? null;
      const mapped = mapDownstreamError(e);
      if (
        mapped.code === "permission_denied" ||
        mapped.code === "api_disabled"
      ) {
        // Downstream answered with a pairing or API-disabled refusal, which
        // means the binary spawned and talked to the client; surface it cleanly
        // under Check 3 without re-asking.
        pairingOrApiFailure = mapped;
      } else {
        checks.push({
          id: "client_and_character",
          label: dChecks.clientLabel,
          passed: false,
          detail: mapped.message,
          fix: fixForDownstreamError(mapped, binaryPath, programName, options.env),
        });
        return {
          ok: false,
          binary_path: binaryPath,
          dispatch_mode: dispatchMode,
          checks,
          journal,
          plugins,
          actions,
        };
      }
    }

    if (avail?.situation?.not_in_game === true) {
      checks.push({
        id: "client_and_character",
        label: dChecks.clientLabel,
        passed: false,
        detail: dChecks.clientNoCharacterDetail,
        fix: dChecks.clientNoCharacterFix,
      });
      return {
        ok: false,
        binary_path: binaryPath,
        dispatch_mode: dispatchMode,
        checks,
        journal,
        plugins,
        actions,
      };
    }

    checks.push({
      id: "client_and_character",
      label: dChecks.clientLabel,
      passed: true,
      detail: pairingOrApiFailure
        ? dChecks.clientRespondedDetail
        : dChecks.clientReadyDetail,
    });

    // Check 3: program paired with observe scope
    if (pairingOrApiFailure) {
      checks.push({
        id: "observe_scope",
        label: dChecks.observeLabel,
        passed: false,
        detail: pairingOrApiFailure.message,
        fix: fixForDownstreamError(pairingOrApiFailure, binaryPath, programName, options.env),
      });
      return {
        ok: false,
        binary_path: binaryPath,
        dispatch_mode: dispatchMode,
        checks,
        journal,
        plugins,
        actions,
      };
    }

    try {
      await callAllowlisted(downstream, "list_objectives");
      checks.push({
        id: "observe_scope",
        label: dChecks.observeLabel,
        passed: true,
        detail: dChecks.observePassedDetail,
      });
    } catch (e) {
      const mapped = mapDownstreamError(e);
      checks.push({
        id: "observe_scope",
        label: dChecks.observeLabel,
        passed: false,
        detail: mapped.message,
        fix: fixForDownstreamError(mapped, binaryPath, programName, options.env),
      });
      return {
        ok: false,
        binary_path: binaryPath,
        dispatch_mode: dispatchMode,
        checks,
        journal,
        plugins,
        actions,
      };
    }

    // Check 4: ship boarded
    if (avail?.situation?.ship === false) {
      checks.push({
        id: "ship_boarded",
        label: dChecks.shipLabel,
        passed: false,
        detail: avail.situation.death_screen
          ? dChecks.shipDeathScreenDetail
          : dChecks.shipNoneDetail,
        fix: dChecks.shipNoneFix,
      });
      return {
        ok: false,
        binary_path: binaryPath,
        dispatch_mode: dispatchMode,
        checks,
        journal,
        plugins,
        actions,
      };
    }

    try {
      const vitals = await callAllowlisted<VitalsProbeResponse>(
        downstream,
        "get_vitals",
      );
      const hullDetail =
        typeof vitals?.hull_hp === "number" && vitals.hull_hp > 0
          ? interpolate(dChecks.shipHullDetail, {
              hullPct: Math.round(
                ((vitals.hull_hp - (vitals.hull_damage ?? 0)) / vitals.hull_hp) *
                  100,
              ),
            })
          : dChecks.shipDetectedDetail;
      checks.push({
        id: "ship_boarded",
        label: dChecks.shipLabel,
        passed: true,
        detail: hullDetail,
      });
    } catch (e) {
      const mapped = mapDownstreamError(e);
      const isNoShip =
        mapped.code === "capability_unavailable" &&
        /\b(no_ship|no ship|ship_not_loaded|not loaded)\b/i.test(mapped.message);
      checks.push({
        id: "ship_boarded",
        label: dChecks.shipLabel,
        passed: false,
        detail: mapped.message,
        fix: isNoShip
          ? dChecks.shipNotLoadedFix
          : fixForDownstreamError(mapped, binaryPath, programName, options.env),
      });
      return {
        ok: false,
        binary_path: binaryPath,
        dispatch_mode: dispatchMode,
        checks,
        journal,
        plugins,
        actions,
      };
    }

    return {
      ok: true,
      binary_path: binaryPath,
      dispatch_mode: dispatchMode,
      checks,
      journal,
      plugins,
      actions,
    };
  } finally {
    await downstream.close?.();
  }
}

export function formatDoctorReport(report: DoctorReport): string {
  const s = getStrings().doctor;
  const lines: string[] = [s.header, ""];
  for (const check of report.checks) {
    const tag = check.passed ? s.tagPass : s.tagFail;
    lines.push(`${tag} ${check.label}: ${check.detail}`);
    if (!check.passed && check.fix) {
      lines.push(interpolate(s.fixIndent, { fix: check.fix }));
    }
  }
  if (report.dispatch_mode !== null) {
    lines.push(
      interpolate(s.info.dispatchModeLine, { mode: report.dispatch_mode }),
    );
  }
  const journalState = report.journal.enabled
    ? interpolate(s.info.journalEnabled, {
        path: report.journal.path,
        fileStatus: report.journal.exists
          ? s.info.journalFileExists
          : s.info.journalFileNotCreated,
      })
    : interpolate(s.info.journalDisabled, { path: report.journal.path });
  lines.push(interpolate(s.info.journalLine, { state: journalState }));

  const pluginState = report.plugins.enabled
    ? interpolate(s.info.pluginsEnabled, {
        loadedCount: report.plugins.loadedCount,
        toolCount: report.plugins.toolCount,
        failedSuffix:
          report.plugins.errorCount > 0
            ? interpolate(s.info.pluginsFailedSuffix, {
                errorCount: report.plugins.errorCount,
              })
            : "",
        dir: report.plugins.dir,
      })
    : interpolate(s.info.pluginsDisabled, { dir: report.plugins.dir });
  lines.push(interpolate(s.info.pluginsLine, { state: pluginState }));

  const actionTag = !report.actions.enabled
    ? s.tagInfo
    : report.actions.paired === true
      ? s.tagPass
      : s.tagWarn;
  const actionModeSuffix = report.actions.dispatch_mode
    ? interpolate(s.info.actionModeSuffix, {
        mode: report.actions.dispatch_mode,
      })
    : "";
  lines.push(
    interpolate(s.info.actionLine, {
      tag: actionTag,
      program: report.actions.program,
      detail: `${report.actions.detail}${actionModeSuffix}`,
    }),
  );
  if (report.actions.enabled && report.actions.paired === false && report.actions.fix) {
    lines.push(interpolate(s.fixIndent, { fix: report.actions.fix }));
  }
  lines.push("");
  lines.push(report.ok ? s.summaryPass : s.summaryFail);
  return lines.join("\n");
}
