/**
 * i18n-ready user-facing CLI string catalog for Muad'Dib (`muaddib-mcp`).
 * Structure-only English (`en`) defaults for `doctor`, `setup`, and `watch`.
 * No translations yet; locale resolution falls back to `"en"`.
 */

export type SupportedLocale = "en";
export const DEFAULT_LOCALE: SupportedLocale = "en";
export const LOCALE_ENV_VAR = "MUADDIB_LOCALE";

export function interpolate(
  template: string,
  vars?: Record<string, string | number>,
): string {
  if (!vars) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : match,
  );
}

export interface DoctorStrings {
  header: string;
  tagPass: string;
  tagFail: string;
  tagInfo: string;
  tagWarn: string;
  fixIndent: string;
  summaryPass: string;
  summaryFail: string;
  checks: {
    binaryLabel: string;
    binaryMissingDetail: string;
    binaryMissingFix: string;
    binaryFoundDetail: string;
    clientLabel: string;
    clientNoCharacterDetail: string;
    clientNoCharacterFix: string;
    clientRespondedDetail: string;
    clientReadyDetail: string;
    observeLabel: string;
    observePassedDetail: string;
    shipLabel: string;
    shipDeathScreenDetail: string;
    shipNoneDetail: string;
    shipNoneFix: string;
    shipHullDetail: string;
    shipDetectedDetail: string;
    shipNotLoadedFix: string;
  };
  fixes: {
    apiDisabled: string;
    permissionDenied: string;
    notConnected: string;
    noShip: string;
    fallback: string;
  };
  info: {
    dispatchModeLine: string;
    journalLine: string;
    journalEnabled: string;
    journalFileExists: string;
    journalFileNotCreated: string;
    journalDisabled: string;
    pluginsLine: string;
    pluginsEnabled: string;
    pluginsFailedSuffix: string;
    pluginsDisabled: string;
    actionLine: string;
    actionModeSuffix: string;
    actionDisabled: string;
    actionSkippedBinary: string;
    actionSkippedBinaryFix: string;
    actionProbePassed: string;
    actionProbeFailed: string;
    actionNotPairedFix: string;
  };
}

export interface SetupStrings {
  readOnlyTitle: string;
  readOnlyDivider: string;
  step1Heading: string;
  step1Line1: string;
  step1Line2: string;
  step2Heading: string;
  step2Line1: string;
  step2Line2: string;
  step2NoteScopes: string;
  step2NoteProgram: string;
  step2NotePath1: string;
  step2NotePath2: string;
  step3Heading: string;
  step3ResolvedPath: string;
  step3AdjustNote: string;
  step3AntigravityHeader: string;
  step3ClaudeDesktopHeader: string;
  step3CursorHeader: string;
  step4Heading: string;
  step4RepoNote: string;
  actionsTitle: string;
  actionsDivider: string;
  actionsIntro1: string;
  actionsIntro2: string;
  actionsStep1Heading: string;
  actionsStep1Hint: string;
  actionsBothComment: string;
  actionsCraftOnlyComment: string;
  actionsShieldOnlyComment: string;
  actionsNeverGrant: string;
  actionsProgramOverride: string;
  actionsFuelReserveOverride: string;
  actionsStep2Heading: string;
  actionsStep3Heading: string;
  actionsRevocationHeading: string;
  actionsRevocationLine1: string;
  actionsRevocationLine2: string;
  presetUnknown: string;
  presetSupported: string;
  presetFallbackHint: string;
  presetTitle: string;
  presetConfigFile: string;
  presetPairHeading: string;
  presetVerifyHeading: string;
  presetClaudeCodeOneLiner: string;
  presetNpxComingNote: string;
  presetNpxVscodeHeading: string;
  presetNpxClaudeCodeOneLiner: string;
  clients: {
    antigravity: { title: string; configPath: string };
    "claude-desktop": { title: string; configPath: string };
    "claude-code": { title: string; configPath: string };
    cursor: { title: string; configPath: string };
    vscode: { title: string; configPath: string };
    ollama: { title: string; configPath: string };
    npx: { title: string; configPath: string };
  };
}

export interface WatchStrings {
  notifyTitle: string;
  started: string;
  startedNotifySuffix: string;
  stopped: string;
  connectError: string;
  terminalStopped: string;
  fixLine: string;
  pollSkipped: string;
  alerts: {
    overheatTemp: string;
    overheatState: string;
    fuelCriticalMins: string;
    fuelCriticalDepleted: string;
    fuelLow2h: string;
    hullDrop: string;
    cargoNearlyFull: string;
  };
}

export interface CliStrings {
  locale: SupportedLocale;
  doctor: DoctorStrings;
  setup: SetupStrings;
  watch: WatchStrings;
}

const EN_STRINGS: CliStrings = Object.freeze({
  locale: "en",
  doctor: Object.freeze({
    header: "Muad'Dib Doctor",
    tagPass: "[PASS]",
    tagFail: "[FAIL]",
    tagInfo: "[INFO]",
    tagWarn: "[WARN]",
    fixIndent: "       Fix: {fix}",
    summaryPass: "All checks passed.",
    summaryFail: "Doctor found issues. Follow the fix above and re-run.",
    checks: Object.freeze({
      binaryLabel: "Ghost Protocol binary",
      binaryMissingDetail: "ghostprotocol.exe was not found at {binaryPath}.",
      binaryMissingFix:
        "Install EVE Frontier or set GHOSTPROTOCOL_PATH to the full path of ghostprotocol.exe.",
      binaryFoundDetail: "Found at {binaryPath}.",
      clientLabel: "Game client & character",
      clientNoCharacterDetail:
        "Game client is running, but no character is in the game yet.",
      clientNoCharacterFix:
        "Log into the game and enter space with your character.",
      clientRespondedDetail: "Ghost Protocol client responded.",
      clientReadyDetail:
        "EVE Frontier client is running and a character is registered.",
      observeLabel: "Observe scope pairing",
      observePassedDetail:
        "Read-only observe call (list_objectives) succeeded.",
      shipLabel: "Ship boarded",
      shipDeathScreenDetail:
        "No ship boarded (character is on the death screen).",
      shipNoneDetail: "No ship is currently boarded.",
      shipNoneFix:
        "Board a ship in EVE Frontier (or respawn and board if on the death screen).",
      shipHullDetail: "Active ship detected ({hullPct}% hull).",
      shipDetectedDetail: "Active ship detected.",
      shipNotLoadedFix:
        "Board a ship in EVE Frontier (or wait a few seconds for ship attributes to load).",
    }),
    fixes: Object.freeze({
      apiDisabled:
        "Enable 'Allow external programs' in EVE Frontier Settings -> GHOST PROTOCOL (if disabled server-side by CCP, wait until it is re-enabled).",
      permissionDenied:
        "Pair read-only with observe scope by running: {pairCmd} and click Allow in the game. Older pairings under \"{legacyProgram}\" can be revoked in EVE Frontier Settings > GHOST PROTOCOL (or set {programEnv}={legacyProgram} to keep using a legacy pairing).",
      notConnected:
        "Launch EVE Frontier, log into the game with your character, and ensure Ghost Protocol is enabled in Settings -> GHOST PROTOCOL.",
      noShip:
        "Board a ship in EVE Frontier (or respawn and board if on the death screen), then wait a few seconds for ship attributes to load.",
      fallback:
        "Verify EVE Frontier is running, paired with --scopes observe, and your character is boarded in a ship.",
    }),
    info: Object.freeze({
      dispatchModeLine: "[INFO] Downstream dispatch mode: {mode}",
      journalLine: "[INFO] Local journal: {state}",
      journalEnabled:
        "enabled (MUADDIB_JOURNAL=1) — {path} ({fileStatus})",
      journalFileExists: "file exists",
      journalFileNotCreated: "not created yet",
      journalDisabled:
        "disabled (default; set MUADDIB_JOURNAL=1 to opt in) — {path}",
      pluginsLine: "[INFO] Plugins: {state}",
      pluginsEnabled:
        "enabled (MUADDIB_PLUGINS=1) — {loadedCount} plugin(s), {toolCount} tool(s) loaded{failedSuffix} from {dir}",
      pluginsFailedSuffix: " ({errorCount} failed)",
      pluginsDisabled:
        "disabled (default; set MUADDIB_PLUGINS=1 to opt in) — {dir}",
      actionLine:
        "{tag} Action pairing (v2, program \"{program}\"): {detail}",
      actionModeSuffix: " [dispatch: {mode}]",
      actionDisabled: "Disabled (default; set {envVar}=1 to opt in).",
      actionSkippedBinary:
        "Enabled ({envVar}=1), skipped probe because ghostprotocol.exe was not found.",
      actionSkippedBinaryFix:
        "Fix the Ghost Protocol binary path first, then run `node dist/index.js setup --actions`.",
      actionProbePassed:
        "Enabled ({envVar}=1) and action program \"{program}\" responded to read-only probe.",
      actionProbeFailed:
        "Enabled ({envVar}=1), but \"{program}\" probe failed ({code}): {message}",
      actionNotPairedFix:
        "Pair action program separately: {pairCmd} (or run 'node dist/index.js setup --actions'). Never grant wallet, combat, fleet, social, or build.",
    }),
  }),
  setup: Object.freeze({
    readOnlyTitle: "Muad'Dib (muaddib-mcp) Setup — Read-Only",
    readOnlyDivider: "========================================",
    step1Heading: "Step 1: Enable Ghost Protocol in EVE Frontier",
    step1Line1:
      "  Open EVE Frontier -> Settings > GHOST PROTOCOL and enable",
    step1Line2:
      "  'Allow external programs' (accept the External Programs terms if prompted).",
    step2Heading: "Step 2: Pair read-only with --scopes observe (PowerShell)",
    step2Line1:
      '  Replace "Your Character Name" with your in-game character name, run the',
    step2Line2:
      "  command below in PowerShell, and click Allow on the in-game popup:",
    step2NoteScopes:
      "  Note: Only --scopes observe is requested. No action or wallet scopes are needed.",
    step2NoteProgram:
      "  To use a custom Ghost Protocol program name, set {programEnv}=<name>.",
    step2NotePath1:
      "  If ghostprotocol.exe is installed elsewhere, replace the path above and set",
    step2NotePath2: "  GHOSTPROTOCOL_PATH in your MCP client config's env block.",
    step3Heading: "Step 3: Add Muad'Dib to your MCP client config",
    step3ResolvedPath: "  Using resolved path on this machine: {distIndexPath}",
    step3AdjustNote:
      "  (Adjust the path in args if you move or install this folder elsewhere.)",
    step3AntigravityHeader:
      "  --- Antigravity (~/.gemini/config/mcp_config.json) ---",
    step3ClaudeDesktopHeader:
      "  --- Claude Desktop (claude_desktop_config.json) ---",
    step3CursorHeader:
      "  --- Cursor (.cursor/mcp.json or ~/.cursor/mcp.json) ---",
    step4Heading: "Step 4: Run doctor to verify your setup (read-only)",
    step4RepoNote:
      "  (Or from this repository folder: node dist/index.js doctor)",
    actionsTitle: "Muad'Dib V2 Action Tools Setup (Opt-In, Confirmation-Gated)",
    actionsDivider: "===========================================================",
    actionsIntro1:
      "Read-only `muaddib` pairing stays untouched. V2 action tools use a SEPARATE",
    actionsIntro2:
      'Ghost Protocol pairing ("{actionProgram}") and remain OFF unless {actionsEnv}=1.',
    actionsStep1Heading:
      "Step 1: Pair the separate action program in PowerShell (choose minimal scopes)",
    actionsStep1Hint:
      '  Replace "Your Character Name" with your in-game character name and click Allow:',
    actionsBothComment: "  # Craft + Raise Shield (industry + ship scopes):",
    actionsCraftOnlyComment: "  # Craft only (industry scope):",
    actionsShieldOnlyComment: "  # Raise Shield only (ship scope):",
    actionsNeverGrant:
      "  NEVER grant wallet, combat, fleet, social, or build scopes in v2.",
    actionsProgramOverride: "  Custom action program override: {envVar}=<name>.",
    actionsFuelReserveOverride:
      "  Custom fuel reserve stop (minutes, default 30): {envVar}=<minutes>.",
    actionsStep2Heading:
      "Step 2: Opt in via {actionsEnv}=1 in your MCP client config",
    actionsStep3Heading:
      "Step 3: Verify both read-only and action pairings with doctor (read-only checks)",
    actionsRevocationHeading: "Revocation:",
    actionsRevocationLine1:
      '  Revoke "{actionProgram}" anytime in EVE Frontier Settings > GHOST PROTOCOL',
    actionsRevocationLine2:
      '  (or remove {actionsEnv}=1) without affecting your read-only "muaddib" pairing.',
    presetUnknown: 'Unknown client preset "{clientName}".',
    presetSupported: "Supported --client values: {supported}.",
    presetFallbackHint:
      "Run `node dist/index.js setup` without --client for the full guide.",
    presetTitle: "Muad'Dib Setup Preset — {title}",
    presetConfigFile: "Config file: {configPath}",
    presetPairHeading: "Pair read-only in EVE Frontier (PowerShell):",
    presetVerifyHeading: "Verify with doctor:",
    presetClaudeCodeOneLiner:
      'CLI one-liner: claude mcp add muaddib -- node "{distIndexPath}"',
    presetNpxComingNote:
      "Note: `npx -y muaddib-mcp` activates once muaddib-mcp is published to npm. Until then, build from source and run `node dist/index.js setup`.",
    presetNpxVscodeHeading: "VS Code (.vscode/mcp.json | User mcp.json):",
    presetNpxClaudeCodeOneLiner:
      "Claude Code CLI one-liner: claude mcp add muaddib -- npx -y muaddib-mcp",
    clients: Object.freeze({
      antigravity: Object.freeze({
        title: "Antigravity",
        configPath: "~/.gemini/config/mcp_config.json",
      }),
      "claude-desktop": Object.freeze({
        title: "Claude Desktop",
        configPath:
          "%APPDATA%\\Claude\\claude_desktop_config.json (Windows) | ~/Library/Application Support/Claude/claude_desktop_config.json (macOS)",
      }),
      "claude-code": Object.freeze({
        title: "Claude Code",
        configPath: "~/.claude.json (user) | .mcp.json (project)",
      }),
      cursor: Object.freeze({
        title: "Cursor",
        configPath: "~/.cursor/mcp.json (global) | .cursor/mcp.json (project)",
      }),
      vscode: Object.freeze({
        title: "VS Code",
        configPath: ".vscode/mcp.json (workspace) | User mcp.json",
      }),
      ollama: Object.freeze({
        title: "Ollama (MCP host / mcphost / ollama-mcp-bridge)",
        configPath: "~/.ollama/mcp.json (or ~/.mcp.json for mcphost)",
      }),
      npx: Object.freeze({
        title: "npx (Zero-Install — coming with npm publish)",
        configPath:
          "Antigravity (~/.gemini/config/mcp_config.json) | Claude Desktop | Cursor | Claude Code (.mcp.json) | Ollama",
      }),
    }),
  }),
  watch: Object.freeze({
    notifyTitle: "Muad'Dib CRITICAL: {code}",
    started:
      "[{timestamp}] Muad'Dib watch started (mode: {mode}, interval: {intervalSeconds}s{notifySuffix}) — press Ctrl+C to stop.",
    startedNotifySuffix: ", notify: on",
    stopped: "[{timestamp}] Muad'Dib watch stopped.",
    connectError: "[{timestamp}] Watch error ({code}): {message}",
    terminalStopped: "[{timestamp}] Watch stopped ({code}): {message}",
    fixLine: "Fix: {fix}",
    pollSkipped: "[{timestamp}] [WARN] Poll skipped ({code}): {message}",
    alerts: Object.freeze({
      overheatTemp:
        "Heat {internal} K exceeds overheat threshold ({overheatAt} K).",
      overheatState: "Ship temperature state is {state}.",
      fuelCriticalMins: "Fuel critical: {mins} min remaining (under 30 min).",
      fuelCriticalDepleted: "Fuel critical: tanks depleted (0 remaining).",
      fuelLow2h: "Fuel low: {hours} h ({mins} min) remaining (under 2 h).",
      hullDrop: "Hull dropped from {prev}% to {current}% (-{drop}%).",
      cargoNearlyFull:
        "Cargo hold is {fillPct}% full ({used} / {cap} m³), over 90%.",
    }),
  }),
});

export const STRINGS: Readonly<Record<SupportedLocale, CliStrings>> =
  Object.freeze({
    en: EN_STRINGS,
  });

export function resolveLocale(
  locale?: string,
  env: NodeJS.ProcessEnv = process.env,
): SupportedLocale {
  const raw = (locale ?? env[LOCALE_ENV_VAR] ?? DEFAULT_LOCALE)
    .trim()
    .toLowerCase();
  if (raw === "en" || raw.startsWith("en-")) {
    return "en";
  }
  return DEFAULT_LOCALE;
}

export function getStrings(
  locale?: string,
  env: NodeJS.ProcessEnv = process.env,
): CliStrings {
  return STRINGS[resolveLocale(locale, env)];
}
