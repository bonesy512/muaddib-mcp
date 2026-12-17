import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ACTIONS_ENABLED_ENV,
  ACTION_PROGRAM_ENV,
  FUEL_RESERVE_MINUTES_ENV,
  resolveActionProgramName,
} from "./actions-downstream.js";
import {
  MUADDIB_PROGRAM_ENV,
  resolveGhostProtocolPath,
  resolveProgramName,
} from "./downstream.js";
import { getStrings, interpolate } from "./strings.js";

export interface SetupGuideOptions {
  binaryPath?: string;
  distIndexPath?: string;
  program?: string;
  env?: NodeJS.ProcessEnv;
}

export function resolveDistIndexPath(override?: string): string {
  if (override && override.trim()) {
    return path.resolve(override.trim());
  }
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(currentDir, "..", "dist", "index.js");
}

export function buildPowerShellPairCommand(
  binaryPath: string,
  program?: string,
  env?: NodeJS.ProcessEnv,
): string {
  const programName = resolveProgramName(program, env);
  return `& "${binaryPath}" --program ${programName} --character "Your Character Name" pair --scopes observe`;
}

export function buildClientConfigJson(distIndexPath: string): string {
  return JSON.stringify(
    {
      mcpServers: {
        "ghost-protocol": {
          command: "node",
          args: [distIndexPath],
        },
      },
    },
    null,
    2,
  );
}

/**
 * Pure text generator for `node dist/index.js setup`.
 * Does not pair, write files, or call downstream.
 */
export function formatSetupGuide(options: SetupGuideOptions = {}): string {
  const s = getStrings(undefined, options.env).setup;
  const binaryPath = resolveGhostProtocolPath(options.binaryPath);
  const distIndexPath = resolveDistIndexPath(options.distIndexPath);
  const pairCommand = buildPowerShellPairCommand(
    binaryPath,
    options.program,
    options.env,
  );
  const configJson = buildClientConfigJson(distIndexPath);

  const lines = [
    s.readOnlyTitle,
    s.readOnlyDivider,
    "",
    s.step1Heading,
    s.step1Line1,
    s.step1Line2,
    "",
    s.step2Heading,
    s.step2Line1,
    s.step2Line2,
    "",
    `  ${pairCommand}`,
    "",
    s.step2NoteScopes,
    interpolate(s.step2NoteProgram, { programEnv: MUADDIB_PROGRAM_ENV }),
    s.step2NotePath1,
    s.step2NotePath2,
    "",
    s.step3Heading,
    interpolate(s.step3ResolvedPath, { distIndexPath }),
    s.step3AdjustNote,
    "",
    s.step3AntigravityHeader,
    configJson,
    "",
    s.step3ClaudeDesktopHeader,
    configJson,
    "",
    s.step3CursorHeader,
    configJson,
    "",
    s.step4Heading,
    `  node "${distIndexPath}" doctor`,
    "",
    s.step4RepoNote,
  ];

  return lines.join("\n");
}

export const SUPPORTED_SETUP_CLIENTS = [
  "antigravity",
  "claude-desktop",
  "claude-code",
  "cursor",
  "vscode",
  "ollama",
  "npx",
] as const;

export type SetupClientPreset = (typeof SUPPORTED_SETUP_CLIENTS)[number];

export interface SetupCliArgs {
  client?: string;
  actions: boolean;
}

export function parseSetupArgs(args: readonly string[]): SetupCliArgs {
  let client: string | undefined;
  let actions = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--actions") {
      actions = true;
    } else if (arg === "--client") {
      const next = args[i + 1];
      if (next !== undefined) {
        client = next.trim();
        i++;
      }
    } else if (arg.startsWith("--client=")) {
      client = arg.slice("--client=".length).trim();
    }
  }
  return { client, actions };
}

export function buildActionPowerShellPairCommand(
  binaryPath: string,
  scopes: string,
  program?: string,
  env?: NodeJS.ProcessEnv,
): string {
  const programName = resolveActionProgramName(program, env);
  return `& "${binaryPath}" --program ${programName} --character "Your Character Name" pair --scopes ${scopes}`;
}

/**
 * Pure text generator for `node dist/index.js setup --actions`.
 * Prints the separate opt-in v2 action pairing commands (`muaddib-actions`).
 * Leaves read-only `muaddib` pairing completely untouched.
 */
export function formatActionsSetupGuide(options: SetupGuideOptions = {}): string {
  const s = getStrings(undefined, options.env).setup;
  const binaryPath = resolveGhostProtocolPath(options.binaryPath);
  const distIndexPath = resolveDistIndexPath(options.distIndexPath);
  const actionProgram = resolveActionProgramName(options.program, options.env);
  const bothCmd = buildActionPowerShellPairCommand(
    binaryPath,
    "observe,industry,ship",
    actionProgram,
    options.env,
  );
  const craftOnlyCmd = buildActionPowerShellPairCommand(
    binaryPath,
    "observe,industry",
    actionProgram,
    options.env,
  );
  const shieldOnlyCmd = buildActionPowerShellPairCommand(
    binaryPath,
    "observe,ship",
    actionProgram,
    options.env,
  );

  const envSnippet = JSON.stringify(
    {
      mcpServers: {
        muaddib: {
          command: "node",
          args: [distIndexPath],
          env: {
            [ACTIONS_ENABLED_ENV]: "1",
          },
        },
      },
    },
    null,
    2,
  );

  return [
    s.actionsTitle,
    s.actionsDivider,
    "",
    s.actionsIntro1,
    interpolate(s.actionsIntro2, {
      actionProgram,
      actionsEnv: ACTIONS_ENABLED_ENV,
    }),
    "",
    s.actionsStep1Heading,
    s.actionsStep1Hint,
    "",
    s.actionsBothComment,
    `  ${bothCmd}`,
    "",
    s.actionsCraftOnlyComment,
    `  ${craftOnlyCmd}`,
    "",
    s.actionsShieldOnlyComment,
    `  ${shieldOnlyCmd}`,
    "",
    s.actionsNeverGrant,
    interpolate(s.actionsProgramOverride, { envVar: ACTION_PROGRAM_ENV }),
    interpolate(s.actionsFuelReserveOverride, {
      envVar: FUEL_RESERVE_MINUTES_ENV,
    }),
    "",
    interpolate(s.actionsStep2Heading, { actionsEnv: ACTIONS_ENABLED_ENV }),
    envSnippet,
    "",
    s.actionsStep3Heading,
    `  $env:${ACTIONS_ENABLED_ENV}="1"; node "${distIndexPath}" doctor`,
    "",
    s.actionsRevocationHeading,
    interpolate(s.actionsRevocationLine1, { actionProgram }),
    interpolate(s.actionsRevocationLine2, { actionsEnv: ACTIONS_ENABLED_ENV }),
  ].join("\n");
}

export function isSupportedSetupClient(name: string): name is SetupClientPreset {
  return (SUPPORTED_SETUP_CLIENTS as readonly string[]).includes(
    name.trim().toLowerCase(),
  );
}

export interface ClientPresetOutput {
  ok: boolean;
  client: string;
  text: string;
}

/**
 * Pure-print config snippet + exact file path for a specific MCP client preset.
 * Never pairs, writes files, or calls downstream.
 */
export function formatClientPreset(
  clientName: string,
  options: SetupGuideOptions = {},
): ClientPresetOutput {
  const s = getStrings(undefined, options.env).setup;
  const normalized = clientName.trim().toLowerCase();
  if (!isSupportedSetupClient(normalized)) {
    return {
      ok: false,
      client: clientName,
      text: [
        interpolate(s.presetUnknown, { clientName }),
        interpolate(s.presetSupported, {
          supported: SUPPORTED_SETUP_CLIENTS.join(", "),
        }),
        s.presetFallbackHint,
      ].join("\n"),
    };
  }

  const binaryPath = resolveGhostProtocolPath(options.binaryPath);
  const distIndexPath = resolveDistIndexPath(options.distIndexPath);
  const pairCommand = buildPowerShellPairCommand(
    binaryPath,
    options.program,
    options.env,
  );

  const standardMcpServersJson = JSON.stringify(
    {
      mcpServers: {
        muaddib: {
          command: "node",
          args: [distIndexPath],
        },
      },
    },
    null,
    2,
  );

  const vscodeJson = JSON.stringify(
    {
      servers: {
        muaddib: {
          type: "stdio",
          command: "node",
          args: [distIndexPath],
        },
      },
    },
    null,
    2,
  );

  const npxMcpServersJson = JSON.stringify(
    {
      mcpServers: {
        muaddib: {
          command: "npx",
          args: ["-y", "muaddib-mcp"],
        },
      },
    },
    null,
    2,
  );

  const npxVscodeJson = JSON.stringify(
    {
      servers: {
        muaddib: {
          type: "stdio",
          command: "npx",
          args: ["-y", "muaddib-mcp"],
        },
      },
    },
    null,
    2,
  );

  const meta = s.clients[normalized];
  const title = meta.title;
  const configPath = meta.configPath;
  const heading = interpolate(s.presetTitle, { title });

  if (normalized === "npx") {
    const lines = [
      heading,
      "=".repeat(heading.length),
      "",
      s.presetNpxComingNote,
      "",
      interpolate(s.presetConfigFile, { configPath }),
      "",
      npxMcpServersJson,
      "",
      s.presetNpxVscodeHeading,
      npxVscodeJson,
      "",
      s.presetNpxClaudeCodeOneLiner,
      "",
      s.presetPairHeading,
      `  ${pairCommand}`,
      "",
      s.presetVerifyHeading,
      "  npx -y muaddib-mcp doctor",
    ];
    return {
      ok: true,
      client: normalized,
      text: lines.join("\n"),
    };
  }

  const snippet = normalized === "vscode" ? vscodeJson : standardMcpServersJson;
  const extraLine =
    normalized === "claude-code"
      ? interpolate(s.presetClaudeCodeOneLiner, { distIndexPath })
      : null;

  const lines = [
    heading,
    "=".repeat(heading.length),
    "",
    interpolate(s.presetConfigFile, { configPath }),
    "",
    snippet,
    ...(extraLine ? ["", extraLine] : []),
    "",
    s.presetPairHeading,
    `  ${pairCommand}`,
    "",
    s.presetVerifyHeading,
    `  node "${distIndexPath}" doctor`,
  ];

  return {
    ok: true,
    client: normalized,
    text: lines.join("\n"),
  };
}
