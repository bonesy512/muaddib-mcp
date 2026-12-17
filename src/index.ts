#!/usr/bin/env node
import crypto from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  ActionDownstreamClient,
  type ActionCaller,
  MockActionCaller,
  isActionsEnabled,
} from "./actions-downstream.js";
import { type Bridge, GhostProtocolBridge, MockBridge } from "./bridge.js";
import { formatDoctorReport, runDoctor } from "./doctor.js";
import {
  formatJournalOffGuide,
  formatJournalTail,
  parseJournalArgs,
  recordSessionEnd,
  recordSessionStart,
} from "./journal.js";
import {
  formatInventoryDiffReport,
  runValidateDiff,
} from "./patch-diff.js";
import { loadAndRegisterPlugins } from "./plugin.js";
import { registerPrompts } from "./prompts.js";
import { registerResources } from "./resources.js";
import {
  formatActionsSetupGuide,
  formatClientPreset,
  formatSetupGuide,
  parseSetupArgs,
} from "./setup.js";
import { registerActionTools, registerTools } from "./tools.js";
import {
  formatValidateReport,
  parseValidateArgs,
  runValidate,
} from "./validate.js";
import { parseWatchArgs, runWatch } from "./watch.js";

/**
 * Muad'Dib (muaddib-mcp) — It sees. It warns. It never flies your ship.
 * Local-only, observe-only MCP layer over EVE Frontier's Ghost Protocol.
 *
 * Run with --mock to develop against fixture data without the game.
 * Run `setup [--client <name>] [--actions]` to print pairing and client configs.
 * Run `doctor` to verify binary, client, observe pairing, boarded ship, journal, plugins, and v2 actions.
 * Run `watch [--interval 15] [--mock] [--notify]` to monitor ship vitals and heat alerts.
 * Run `journal [--tail 20] | --off` to inspect or disable the opt-in local journal.
 * Run `validate [--mock] [--json] [--diff]` to run every read-only tool once, check shape drift, or diff downstream inventory against docs/official-tools.md.
 */

const cliArgs = process.argv.slice(2);

async function runServer() {
  const useMock = cliArgs.includes("--mock");
  const bridge: Bridge = useMock ? new MockBridge() : new GhostProtocolBridge();

  const server = new McpServer({
    name: "muaddib",
    version: "1.0.0-rc.3",
  });

  registerTools(server, bridge);
  registerPrompts(server);
  registerResources(server, bridge);

  // V2 design-gated action tools: only registered when MUADDIB_ACTIONS=1.
  let actionCaller: ActionCaller | null = null;
  if (isActionsEnabled()) {
    actionCaller = useMock
      ? new MockActionCaller()
      : new ActionDownstreamClient();
    registerActionTools(server, bridge, actionCaller);
    console.error("[muaddib] v2 action tools enabled (MUADDIB_ACTIONS=1, confirmation-gated)");
  }

  const pluginResult = await loadAndRegisterPlugins(server, bridge);
  if (pluginResult.enabled) {
    console.error(
      `[muaddib] plugins loaded: ${pluginResult.loadedCount} plugin(s), ${pluginResult.toolCount} tool(s)${pluginResult.errors.length > 0 ? `, ${pluginResult.errors.length} error(s)` : ""}`,
    );
  }

  try {
    await bridge.connect();
  } catch (e) {
    // Tools still register; each call returns a structured error
    // until the bridge connects. Never crash the MCP handshake.
    console.error(`[muaddib] bridge not connected: ${(e as Error).message}`);
  }
  const transport = new StdioServerTransport();
  const modeLabel: "live" | "mock" = useMock ? "mock" : "live";
  const serverSessionId = `server-${crypto.randomUUID().slice(0, 8)}`;
  const serverStartedMs = Date.now();
  let sessionClosed = false;
  const finishServerSession = (reason: string) => {
    if (sessionClosed) return;
    sessionClosed = true;
    const durSec = Math.max(0, Math.round((Date.now() - serverStartedMs) / 1000));
    recordSessionEnd("server", modeLabel, serverSessionId, durSec, { reason });
  };

  transport.onclose = () => {
    finishServerSession("transport_closed");
    void bridge.close?.();
    void actionCaller?.close?.();
  };
  process.once("SIGINT", () => finishServerSession("sigint"));
  process.once("SIGTERM", () => finishServerSession("sigterm"));

  await server.connect(transport);
  recordSessionStart("server", modeLabel, serverSessionId);
  console.error(`[muaddib] ready (${modeLabel} bridge)`);
}

async function main() {
  if (cliArgs[0] === "setup") {
    const { client, actions } = parseSetupArgs(cliArgs.slice(1));
    if (actions) {
      console.log(formatActionsSetupGuide());
      process.exit(0);
    }
    if (client !== undefined) {
      const preset = formatClientPreset(client);
      if (preset.ok) {
        console.log(preset.text);
        process.exit(0);
      } else {
        console.error(preset.text);
        process.exit(1);
      }
    }
    console.log(formatSetupGuide());
    process.exit(0);
  }
  if (cliArgs[0] === "doctor") {
    const report = await runDoctor();
    console.log(formatDoctorReport(report));
    process.exit(report.ok ? 0 : 1);
  }
  if (cliArgs[0] === "watch") {
    const { intervalSeconds, mock, notify } = parseWatchArgs(cliArgs.slice(1));
    const controller = new AbortController();
    const onStop = () => controller.abort();
    process.on("SIGINT", onStop);
    process.on("SIGTERM", onStop);
    try {
      const result = await runWatch({
        intervalSeconds,
        mock,
        notify,
        signal: controller.signal,
      });
      process.exit(result.exitCode);
    } finally {
      process.off("SIGINT", onStop);
      process.off("SIGTERM", onStop);
    }
  }
  if (cliArgs[0] === "journal") {
    const { tail, off } = parseJournalArgs(cliArgs.slice(1));
    console.log(off ? formatJournalOffGuide() : formatJournalTail(tail));
    process.exit(0);
  }
  if (cliArgs[0] === "validate") {
    const { mock, json, diff } = parseValidateArgs(cliArgs.slice(1));
    if (diff) {
      const diffReport = await runValidateDiff({ mock });
      console.log(
        json
          ? JSON.stringify(diffReport, null, 2)
          : formatInventoryDiffReport(diffReport),
      );
      process.exit(diffReport.ok ? 0 : 1);
    }
    const report = await runValidate({ mock });
    console.log(json ? JSON.stringify(report, null, 2) : formatValidateReport(report));
    process.exit(report.ok ? 0 : 1);
  }
  await runServer();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
