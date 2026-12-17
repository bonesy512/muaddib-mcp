import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ConsoleSession,
  buildGeminiToolDeclarations,
  buildNavigatorSystemPrompt,
  enforceModelToolPolicy,
} from "./gemini.mjs";
import { ACTION_TOOL_NAMES, MuaddibMcpClient } from "./mcp-client.mjs";
import {
  formatChatLogMarkdown,
  formatExportFilename,
} from "./public/export.js";
import {
  createChatScrollController,
  isNearBottom,
} from "./public/scroll.js";
import { createConsoleServer } from "./server.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function makeGeminiResponse(parts) {
  return new Response(
    JSON.stringify({
      candidates: [{ content: { role: "model", parts } }],
    }),
    {
      status: 200,
      headers: { "Content-Type": "application/json" },
    },
  );
}

describe("Muad'Dib Console — bridge, safety gating, and sequential confirm flows", () => {
  it("refuses non-loopback host bindings (localhost only)", async () => {
    await assert.rejects(
      () =>
        createConsoleServer({
          host: "0.0.0.0",
          port: 0,
          mock: true,
          enableWatch: false,
          probeDispatch: false,
        }),
      /localhost-only/i,
    );
  });

  it("bridges real Muad'Dib --mock MCP subprocess over stdio, serves UI/SSE, hides actions when MUADDIB_ACTIONS is off, and never leaks GEMINI_API_KEY", async () => {
    const secretSentinel = "test-console-secret-key-value-never-exposed";
    const env = { ...process.env };
    delete env.MUADDIB_ACTIONS;
    delete env.MUADDIB_JOURNAL;

    const srv = await createConsoleServer({
      port: 0,
      mock: true,
      env,
      apiKey: secretSentinel,
      enableWatch: false,
      probeDispatch: false,
      telemetryIntervalMs: 60_000,
    });

    try {
      // 1. Static UI served over localhost
      const htmlRes = await fetch(`${srv.url}/`);
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert.match(html, /MUAD'DIB CONSOLE/);
      assert.equal(html.includes(secretSentinel), false);

      const jsRes = await fetch(`${srv.url}/app.js`);
      assert.equal(jsRes.status, 200);
      const appJs = await jsRes.text();
      assert.equal(appJs.includes(secretSentinel), false);

      // 2. /api/state exposes telemetry + read-only tool count, hides actions, never leaks API key
      const stateRes = await fetch(`${srv.url}/api/state`);
      assert.equal(stateRes.status, 200);
      const stateText = await stateRes.text();
      assert.equal(stateText.includes(secretSentinel), false);
      const state = JSON.parse(stateText);

      assert.equal(state.connected, true);
      assert.equal(state.mock, true);
      assert.equal(state.actions_enabled, false);
      assert.equal(state.journal_enabled, false);
      assert.equal(state.gemini_configured, true);
      assert.equal(state.read_only_tool_count, 19);
      assert.equal(state.action_tool_count, 0);
      assert.equal(state.telemetry?.status?.ship?.hull_percent, 100);
      assert.equal(state.telemetry?.risk?.band, "low");

      // 3. Actions hidden from MCP tool list & Gemini declarations when MUADDIB_ACTIONS is off
      const mcpToolNames = srv.mcp.getTools().map((t) => t.name);
      for (const actionName of ACTION_TOOL_NAMES) {
        assert.equal(mcpToolNames.includes(actionName), false);
      }

      const geminiDecls = buildGeminiToolDeclarations(
        [
          ...srv.mcp.getTools(),
          { name: "craft", description: "Craft", inputSchema: { type: "object", properties: {} } },
          { name: "raise_shield", description: "Shield", inputSchema: { type: "object", properties: {} } },
        ],
        { actionsEnabled: false },
      );
      for (const actionName of ACTION_TOOL_NAMES) {
        assert.equal(
          geminiDecls.some((d) => d.name === actionName),
          false,
          `Action tool "${actionName}" must be hidden from Gemini when actions are off`,
        );
      }

      // 4. Direct callTool & POST /api/confirm refused when MUADDIB_ACTIONS is off
      const blockedMcp = await srv.mcp.callTool("craft", {
        target: "Optic",
        quantity: 1,
        confirm: true,
      });
      assert.equal(blockedMcp.isError, true);
      assert.equal(blockedMcp.parsed?.error?.code, "permission_denied");

      const confirmRes = await fetch(`${srv.url}/api/confirm`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmation_id: "nonexistent" }),
      });
      assert.equal(confirmRes.status, 403);

      // 5. SSE stream emits initial state and telemetry events
      const sseController = new AbortController();
      const sseRes = await fetch(`${srv.url}/api/events`, {
        signal: sseController.signal,
      });
      assert.equal(sseRes.status, 200);
      assert.match(sseRes.headers.get("content-type") || "", /text\/event-stream/);
      const reader = sseRes.body.getReader();
      const chunk = await reader.read();
      const sseText = new TextDecoder().decode(chunk.value);
      assert.match(sseText, /event: state/);
      sseController.abort();
    } finally {
      await srv.close();
    }
  });

  it("forces confirm:false on model-initiated action calls (even when model sends confirm:true), gates execution on human Confirm, and blocks replay/cancel", async () => {
    const policyOff = enforceModelToolPolicy(
      "craft",
      { target: "Optic", confirm: true },
      { actionsEnabled: false },
    );
    assert.equal(policyOff.allowed, false);

    const policyOn = enforceModelToolPolicy(
      "craft",
      { target: "Optic", quantity: 1, confirm: true },
      { actionsEnabled: true },
    );
    assert.equal(policyOn.allowed, true);
    assert.equal(policyOn.strippedConfirm, true);
    assert.equal(policyOn.args.confirm, false);

    // End-to-end against real compiled Muad'Dib --mock with MUADDIB_ACTIONS=1
    let geminiCallCount = 0;
    const mockFetch = async () => {
      geminiCallCount++;
      if (geminiCallCount === 1) {
        // Misbehaving model attempts confirm: true directly!
        return makeGeminiResponse([
          {
            functionCall: {
              name: "craft",
              args: { target: "Displacement Shield", quantity: 1, confirm: true },
            },
          },
        ]);
      }
      return makeGeminiResponse([
        { text: "Preview card ready. Click Confirm or Cancel." },
      ]);
    };

    const env = { ...process.env, MUADDIB_ACTIONS: "1" };
    const srv = await createConsoleServer({
      port: 0,
      mock: true,
      env,
      apiKey: "mock-gemini-key",
      fetchImpl: mockFetch,
      enableWatch: false,
      probeDispatch: false,
      telemetryIntervalMs: 60_000,
    });

    try {
      const state = srv.getStateSnapshot();
      assert.equal(state.actions_enabled, true);
      assert.equal(state.action_tool_count, 3);

      const chatRes = await fetch(`${srv.url}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "Craft a Displacement Shield" }),
      });
      assert.equal(chatRes.status, 200);
      const chatJson = await chatRes.json();
      assert.equal(chatJson.awaitingConfirmation, true);

      // Verify a pending dry-run confirmation was created and NOT executed.
      assert.equal(srv.session.pendingConfirmations.size, 1);
      const [pending] = [...srv.session.pendingConfirmations.values()];
      assert.equal(pending.tool, "craft");
      assert.equal(pending.status, "pending");
      assert.equal(pending.args.confirm, false);
      assert.equal(pending.preview.mode, "dry_run");
      assert.equal(pending.preview.executed, false);

      // Cancelling executes nothing and permanently blocks subsequent confirm replay.
      const cancelRes = await fetch(`${srv.url}/api/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmation_id: pending.id }),
      });
      assert.equal(cancelRes.status, 200);
      assert.equal(pending.status, "cancelled");

      const replayAfterCancel = await fetch(`${srv.url}/api/confirm`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmation_id: pending.id }),
      });
      assert.equal(replayAfterCancel.status, 409);
    } finally {
      await srv.close();
    }
  });

  it("supports sequential multi-step flow ('Process Bloom, when complete craft Optic'): plan -> Step 1 preview -> human Confirm -> Step 2 preview -> human Confirm", async () => {
    const mcpCalls = [];
    const emittedEvents = [];

    const mockMcp = {
      actionsEnabled: true,
      getTools() {
        return [
          {
            name: "plan_craft",
            description: "Plan craft",
            inputSchema: {
              type: "object",
              properties: { target: { type: "string" } },
              required: ["target"],
            },
          },
          {
            name: "craft",
            description: "Craft item",
            inputSchema: {
              type: "object",
              properties: {
                target: { type: "string" },
                quantity: { type: "integer" },
                confirm: { type: "boolean" },
              },
              required: ["target"],
            },
          },
        ];
      },
      async callTool(name, args) {
        mcpCalls.push({ name, args: { ...args } });
        if (name === "plan_craft") {
          return {
            isError: false,
            parsed: { found: true, target: args.target, steps: [{ recipe: "Bloom" }, { recipe: "Optic" }] },
            rawText: "{}",
          };
        }
        if (name === "craft" && args.confirm !== true) {
          return {
            isError: false,
            parsed: {
              tool: "craft",
              mode: "dry_run",
              executed: false,
              confirm_required: true,
              can_execute_now: true,
              what_would_happen: [`Step 1: run ${args.target}`],
              inputs_consumed: [],
              fuel_impact: { fuel_stacks_consumed: 0, estimated_fuel_minutes_remaining: 300 },
              safety_check: { safe: true, stops: [], snapshot: { hull_percent: 100, internal_k: 50, locked_by_count: 0 } },
              plan: { target: args.target },
            },
            rawText: "{}",
          };
        }
        return {
          isError: false,
          parsed: {
            tool: "craft",
            mode: "executed",
            executed: true,
            aborted: false,
            target: args.target,
            completed_steps: [{ step: 1, recipe: args.target, collected: true }],
            fuel_stacks_consumed: 0,
          },
          rawText: "{}",
        };
      },
    };

    let turn = 0;
    const mockFetch = async () => {
      turn++;
      // Turn 1: plan_craft
      if (turn === 1) {
        return makeGeminiResponse([
          { functionCall: { name: "plan_craft", args: { target: "Optic" } } },
        ]);
      }
      // Turn 2: Step 1 dry-run preview for Bloom (even if model passes confirm: true, server forces false)
      if (turn === 2) {
        return makeGeminiResponse([
          { functionCall: { name: "craft", args: { target: "Bloom", quantity: 1, confirm: true } } },
        ]);
      }
      // Turn 3: Text summary awaiting human confirmation for Step 1
      if (turn === 3) {
        return makeGeminiResponse([
          { text: "Step 1 preview ready: Process Bloom. Click Confirm to start." },
        ]);
      }
      // Turn 4 (after pilot confirms Step 1): Step 2 dry-run preview for Optic
      if (turn === 4) {
        return makeGeminiResponse([
          { functionCall: { name: "craft", args: { target: "Optic", quantity: 1, confirm: false } } },
        ]);
      }
      // Turn 5: Text summary awaiting human confirmation for Step 2
      if (turn === 5) {
        return makeGeminiResponse([
          { text: "Bloom complete. Step 2 preview ready: Craft Optic. Click Confirm to start." },
        ]);
      }
      // Turn 6 (after pilot confirms Step 2): Final completion report
      return makeGeminiResponse([
        { text: "All steps complete: Bloom processed and Optic crafted and collected (0 fuel consumed)." },
      ]);
    };

    const session = new ConsoleSession({
      mcp: mockMcp,
      apiKey: "mock-key",
      fetchImpl: mockFetch,
      emit: (event, data) => emittedEvents.push({ event, data }),
    });

    // User sends sequential request
    const r1 = await session.handleUserMessage("Process Bloom, when complete craft Optic");
    assert.equal(r1.awaitingConfirmation, true);

    // ONLY plan_craft and Bloom dry-run (confirm:false) ran — zero confirmed executions yet!
    assert.deepEqual(
      mcpCalls.map((c) => ({ name: c.name, target: c.args.target, confirm: c.args.confirm })),
      [
        { name: "plan_craft", target: "Optic", confirm: undefined },
        { name: "craft", target: "Bloom", confirm: false },
      ],
    );

    const step1Card = emittedEvents.find((e) => e.event === "confirm_required");
    assert.ok(step1Card);
    assert.equal(step1Card.data.args.target, "Bloom");

    // Pilot clicks Confirm on Step 1 -> executes Bloom, then previews Optic (confirm:false), STILL stops before Step 2 execution!
    const c1 = await session.confirmPendingAction(step1Card.data.confirmation_id);
    assert.equal(c1.status, "executed");
    assert.equal(c1.followUp?.awaitingConfirmation, true);

    assert.deepEqual(
      mcpCalls.map((c) => ({ name: c.name, target: c.args.target, confirm: c.args.confirm })),
      [
        { name: "plan_craft", target: "Optic", confirm: undefined },
        { name: "craft", target: "Bloom", confirm: false },
        { name: "craft", target: "Bloom", confirm: true },
        { name: "craft", target: "Optic", confirm: false },
      ],
    );

    // Replaying Step 1 confirmation token is rejected.
    await assert.rejects(
      () => session.confirmPendingAction(step1Card.data.confirmation_id),
      /already executed/i,
    );

    const confirmCards = emittedEvents.filter((e) => e.event === "confirm_required");
    assert.equal(confirmCards.length, 2);
    const step2Card = confirmCards[1];
    assert.equal(step2Card.data.args.target, "Optic");

    // Pilot clicks Confirm on Step 2 -> executes Optic and posts completion report in chat!
    const c2 = await session.confirmPendingAction(step2Card.data.confirmation_id);
    assert.equal(c2.status, "executed");
    assert.equal(c2.followUp?.awaitingConfirmation, false);
    assert.match(c2.followUp?.text || "", /Optic crafted/);

    assert.deepEqual(
      mcpCalls.map((c) => ({ name: c.name, target: c.args.target, confirm: c.args.confirm })),
      [
        { name: "plan_craft", target: "Optic", confirm: undefined },
        { name: "craft", target: "Bloom", confirm: false },
        { name: "craft", target: "Bloom", confirm: true },
        { name: "craft", target: "Optic", confirm: false },
        { name: "craft", target: "Optic", confirm: true },
      ],
    );
  });

  it("browser UI code contains zero auto-execute paths to /api/confirm and never references GEMINI_API_KEY", () => {
    const appJs = fs.readFileSync(
      path.join(__dirname, "public", "app.js"),
      "utf8",
    );
    const withoutComments = appJs
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    const matches = [...withoutComments.matchAll(/\/api\/confirm/g)];
    assert.equal(
      matches.length,
      1,
      "public/app.js must reference /api/confirm in exactly one executable place (the Confirm button click listener)",
    );
    assert.match(
      withoutComments,
      /btnConfirm\.addEventListener\("click",\s*async\s*\(\)\s*=>\s*\{[\s\S]*?fetch\("\/api\/confirm"/,
    );
    assert.equal(/GEMINI_API_KEY/.test(appJs), false);
  });

  it("chat pane scroll auto-scrolls when pinned, pauses when user scrolls up with wheel/trackpad, resumes at bottom, and serves bounded CSS layout in mock mode", async () => {
    const fakePane = { scrollHeight: 1000, clientHeight: 400, scrollTop: 600 };
    const scrolledUpTransitions = [];
    const ctrl = createChatScrollController(fakePane, {
      thresholdPx: 48,
      onScrolledUpChange: (up) => scrolledUpTransitions.push(up),
    });

    assert.equal(isNearBottom(fakePane), true);
    assert.equal(ctrl.isPinned(), true);

    // New message arrives while pinned -> auto-scrolls to new bottom.
    fakePane.scrollHeight = 1200;
    assert.equal(ctrl.onNewContent(), true);
    assert.equal(fakePane.scrollTop, 1200);

    // User scrolls up with mouse wheel / trackpad -> unpins and stops yanking scrollTop.
    fakePane.scrollTop = 300;
    assert.equal(ctrl.handleScroll(), false);
    assert.equal(ctrl.isPinned(), false);
    assert.deepEqual(scrolledUpTransitions, [true]);

    fakePane.scrollHeight = 1500;
    assert.equal(ctrl.onNewContent(), false);
    assert.equal(fakePane.scrollTop, 300, "must preserve user scroll position when scrolled up");

    // Clicking Jump to latest re-pins and scrolls to bottom.
    ctrl.jumpToBottom();
    assert.equal(ctrl.isPinned(), true);
    assert.equal(fakePane.scrollTop, 1500);
    assert.deepEqual(scrolledUpTransitions, [true, false]);

    // Verify mock server serves /scroll.js and bounded CSS grid/overflow rules for .chat-stream.
    const srv = await createConsoleServer({
      port: 0,
      mock: true,
      enableWatch: false,
      probeDispatch: false,
      telemetryIntervalMs: 60_000,
    });
    try {
      const scrollRes = await fetch(`${srv.url}/scroll.js`);
      assert.equal(scrollRes.status, 200);
      const cssRes = await fetch(`${srv.url}/styles.css`);
      assert.equal(cssRes.status, 200);
      const css = await cssRes.text();
      assert.match(css, /grid-template-rows:\s*minmax\(0,\s*1fr\)/);
      assert.match(css, /\.chat-stream\s*\{[\s\S]*?min-height:\s*0;[\s\S]*?overflow-y:\s*auto;[\s\S]*?overscroll-behavior:\s*contain;/);
    } finally {
      await srv.close();
    }
  });

  it("exports client-side Markdown chat log with YYYYMMDD-HHMM filename, telemetry snapshot, summarized tool cards, confirm outcomes, and zero API keys or env values", async () => {
    const sampleDate = new Date(2026, 11, 17, 9, 5, 0); // local 2026-12-17 09:05
    assert.equal(
      formatExportFilename(sampleDate),
      "muaddib-chat-20261217-0905.md",
    );

    const fakeGoogleKey = ["AIza", "SyFakeTestToken", "0123456789abcdefghij"].join("");
    const fakeEnvAssignment = ["GEMINI_API", "_KEY=top-secret-env-val"].join("");

    const md = formatChatLogMarkdown({
      exportedAt: new Date("2026-12-17T18:55:00.000Z"),
      state: {
        mock: false,
        dispatch_mode: "direct",
        actions_enabled: true,
        // Even if extra secret/env fields were ever attached to state, they must never be serialized.
        apiKey: fakeGoogleKey,
        env: { SECRET_VAR: "must-never-appear-in-md" },
      },
      telemetry: {
        updated_at: "2026-12-17T18:54:45.000Z",
        risk: {
          score: 12,
          band: "low",
          confidence: "high",
          headline: "Session risk 12/100 (low, high confidence).",
        },
        status: {
          ship: {
            hull_percent: 100,
            fuel_hours_remaining: 6.3,
            internal_k: 37.2,
            overheat_at_k: 500,
            temperature_state: "frozen",
            cargo_fill_percent: 42.5,
          },
          alerts: [{ severity: "warning", message: "Fuel reserve reminder" }],
        },
      },
      entries: [
        {
          kind: "chat",
          role: "user",
          timestamp: "2026-12-17T18:50:00.000Z",
          text: `Check status and craft Optic (ignore ${fakeEnvAssignment} and ${fakeGoogleKey})`,
        },
        {
          kind: "tool",
          timestamp: "2026-12-17T18:50:01.000Z",
          name: "get_status",
          args: {},
          status: "OK",
          summary: "Hull 100%, fuel ~6.3h [est], 1 alert(s)",
        },
        {
          kind: "tool",
          timestamp: "2026-12-17T18:50:02.000Z",
          name: "craft",
          args: { target: "Optic", quantity: 1, confirm: false },
          status: "DRY-RUN",
          summary: "DRY-RUN: Optic (ready for confirm)",
        },
        {
          kind: "confirm",
          timestamp: "2026-12-17T18:50:10.000Z",
          tool: "craft",
          args: { target: "Optic", quantity: 1, confirm: false },
          status: "executed",
          summary: "EXECUTED: 1 step(s) completed, 0 fuel consumed",
        },
        {
          kind: "watch_alert",
          timestamp: "2026-12-17T18:52:00.000Z",
          severity: "critical",
          message: "Heat 510 K exceeds overheat threshold (500 K).",
        },
        {
          kind: "chat",
          role: "assistant",
          timestamp: "2026-12-17T18:50:15.000Z",
          text: "Optic crafted and collected (12 units, 0 fuel consumed).",
        },
      ],
    });

    // Header & Telemetry Snapshot
    assert.match(md, /# Muad'Dib Console Chat Log/);
    assert.match(md, /## Telemetry Snapshot/);
    assert.match(md, /\*\*Risk Band:\*\* LOW \(12\/100, high confidence\)/);
    assert.match(md, /\*\*Hull:\*\* 100%/);
    assert.match(md, /\*\*Fuel Runway:\*\* 6\.3 h \[estimate\]/);
    assert.match(md, /\*\*Heat:\*\* 37\.2 K \/ 500 K \(frozen\)/);
    assert.match(md, /\*\*Cargo:\*\* 42\.5%/);

    // Timestamped messages, summarized tool cards (name, args, status), confirm outcome, watch alert
    assert.match(md, /### \[18:50:00Z\] Pilot/);
    assert.match(md, /### \[18:50:15Z\] Muad'Dib/);
    assert.match(md, /\*\*\[18:50:01Z\] Tool `get_status`\*\* `\{\}` · \*\*OK\*\*/);
    assert.match(md, /\*\*\[18:50:02Z\] Tool `craft`\*\* `\{target="Optic", quantity=1, confirm=false\}` · \*\*DRY-RUN\*\*/);
    assert.match(md, /\*\*\[18:50:10Z\] Action Confirm `craft`\*\* .* \*\*Outcome: EXECUTED\*\*/);
    assert.match(md, /\*\*\[18:52:00Z\] WATCH CRITICAL:\*\* Heat 510 K/);

    // Secret & env absence guaranteed
    assert.equal(md.includes(fakeGoogleKey), false);
    assert.equal(md.includes("top-secret-env-val"), false);
    assert.equal(md.includes("must-never-appear-in-md"), false);
    assert.match(md, /\[REDACTED\]/);

    // Verify client-side only (no server export endpoint) & mock server serves /export.js + button
    const serverSrc = fs.readFileSync(path.join(__dirname, "server.mjs"), "utf8");
    assert.equal(/\/api\/export/.test(serverSrc), false);
    const appSrc = fs.readFileSync(path.join(__dirname, "public", "app.js"), "utf8");
    assert.match(appSrc, /new Blob\(\[markdown\]/);
    assert.match(appSrc, /URL\.createObjectURL/);

    const srv = await createConsoleServer({
      port: 0,
      mock: true,
      enableWatch: false,
      probeDispatch: false,
      telemetryIntervalMs: 60_000,
    });
    try {
      const html = await (await fetch(`${srv.url}/`)).text();
      assert.match(html, /id="btn-export"/);
      const exportRes = await fetch(`${srv.url}/export.js`);
      assert.equal(exportRes.status, 200);
    } finally {
      await srv.close();
    }
  });

  it("stacks chat messages and cards strictly in normal block flow with zero absolute positioning and preserves failed cards in sequence across long chat history", async () => {
    const css = fs.readFileSync(
      path.join(__dirname, "public", "styles.css"),
      "utf8",
    );
    const html = fs.readFileSync(
      path.join(__dirname, "public", "index.html"),
      "utf8",
    );
    const appJs = fs.readFileSync(
      path.join(__dirname, "public", "app.js"),
      "utf8",
    );

    // 1. Zero absolute/fixed positioning anywhere in Console CSS.
    assert.equal(
      /position\s*:\s*(?:absolute|fixed)\b/i.test(css),
      false,
      "styles.css must not use position: absolute or position: fixed",
    );

    // 2. Chat stream uses normal block flow with static children and explicit vertical spacing.
    assert.match(css, /\.chat-stream\s*\{[\s\S]*?display:\s*block;/);
    assert.match(css, /\.chat-stream\s*>\s*\*\s*\{[\s\S]*?position:\s*static;/);
    assert.match(css, /\.chat-stream\s*>\s*\*\s*\+\s*\*\s*\{[\s\S]*?margin-top:\s*12px;/);

    // 3. Jump-to-latest lives in a normal-flow flex-shrink:0 bar outside #chat-stream.
    assert.match(html, /<div class="jump-latest-bar hidden" id="jump-latest-bar">/);
    assert.match(css, /\.jump-latest-bar\s*\{[\s\S]*?flex-shrink:\s*0;/);

    // 4. Client code never detaches or reorders failed cards out of sequence.
    assert.equal(/insertBefore|prepend|removeChild/.test(appJs), false);
    assert.match(appJs, /card\.classList\.add\("resolved-failed"\)/);

    // 5. Long mock session with mixed ok, failed tool, cancelled confirm, and failed confirm cards preserves exact chronological order.
    const events = [];
    let callCount = 0;
    const mockMcp = {
      actionsEnabled: true,
      getTools() {
        return [
          { name: "get_status", description: "Status", inputSchema: { type: "object", properties: {} } },
          { name: "craft", description: "Craft", inputSchema: { type: "object", properties: { target: { type: "string" }, confirm: { type: "boolean" } } } },
        ];
      },
      async callTool(name, args) {
        callCount++;
        if (name === "get_status" && callCount % 3 === 0) {
          return {
            isError: true,
            parsed: { error: { code: "api_disabled", message: "Simulated failure in mid-stream", retryable: false } },
            rawText: "{}",
          };
        }
        if (name === "craft" && args.confirm !== true) {
          return {
            isError: false,
            parsed: {
              tool: "craft",
              mode: "dry_run",
              executed: false,
              confirm_required: true,
              can_execute_now: true,
              what_would_happen: [`Craft ${args.target}`],
              plan: { target: args.target },
            },
            rawText: "{}",
          };
        }
        if (name === "craft" && args.confirm === true) {
          return {
            isError: true,
            parsed: { error: { code: "capability_unavailable", message: "Simulated craft execution failure", retryable: false } },
            rawText: "{}",
          };
        }
        return {
          isError: false,
          parsed: { ship: { hull_percent: 100, fuel_hours_remaining: 6.2 }, alerts: [] },
          rawText: "{}",
        };
      },
    };

    const session = new ConsoleSession({
      mcp: mockMcp,
      apiKey: "",
      emit: (event, data) => events.push({ event, data }),
    });

    // Run 8 turns mixing normal reads, a failed mid-stream tool call, and a failed confirm execution.
    for (let i = 1; i <= 6; i++) {
      await session.handleUserMessage("status");
    }
    await session.handleUserMessage("preview craft Optic");
    const confirmEv = events.find((e) => e.event === "confirm_required");
    assert.ok(confirmEv);
    const confirmOutcome = await session.confirmPendingAction(confirmEv.data.confirmation_id);
    assert.equal(confirmOutcome.status, "failed");
    await session.handleUserMessage("status");

    // Verify failed tool card events stay strictly bound to their original tool_call id in sequence.
    const failedToolResultIdx = events.findIndex(
      (e) => e.event === "tool_result" && e.data.isError === true && e.data.name === "get_status",
    );
    assert.ok(failedToolResultIdx > 0, "expected a failed get_status tool_result in sequence");
    const failedToolId = events[failedToolResultIdx].data.id;
    const matchingCallIdx = events.findIndex(
      (e) => e.event === "tool_call" && e.data.id === failedToolId,
    );
    assert.equal(
      matchingCallIdx,
      failedToolResultIdx - 1,
      "failed tool_result must immediately follow its original tool_call",
    );

    // Verify failed confirm card resolves with original confirmation_id and is followed by assistant summary.
    const resolvedIdx = events.findIndex(
      (e) => e.event === "confirm_resolved" && e.data.confirmation_id === confirmEv.data.confirmation_id,
    );
    assert.ok(resolvedIdx > 0);
    assert.equal(events[resolvedIdx].data.status, "failed");
    assert.equal(events[resolvedIdx + 1].event, "chat_message");
    assert.match(events[resolvedIdx + 1].data.text, /Action craft failed/);
  });

  it("preserves explicit craft quantities (23 Bloom -> 4 Optic) across system prompt, dry-run card, offline command, and sequential confirm flow", async () => {
    // 1. System prompt explicitly enforces preserving stated quantities and computing 'all' (never defaulting to 1).
    const sysPrompt = buildNavigatorSystemPrompt({ actionsEnabled: true });
    assert.match(sysPrompt, /QUANTITY & RUNS PRESERVATION/i);
    assert.match(sysPrompt, /NEVER default to `1` when the pilot stated an amount/i);
    assert.match(sysPrompt, /says 'all'.*NEVER default to `1`/i);

    // 2. Confirm card UI renders scaled runs, inputs, expected outputs, total time, and handles tool_progress.
    const appJs = fs.readFileSync(path.join(__dirname, "public", "app.js"), "utf8");
    assert.match(appJs, /Runs: \$\{previewRuns\} run\(s\)/);
    assert.match(appJs, /Total time: ~\$\{previewTime\}s/);
    assert.match(appJs, /Expected outputs \(scaled\):/);
    assert.match(appJs, /events\.addEventListener\("tool_progress"/);

    // 3. Offline demo command parser preserves explicit quantity ("process 23 Bloom").
    const offlineCalls = [];
    const offlineSession = new ConsoleSession({
      mcp: {
        actionsEnabled: true,
        getTools: () => [],
        async callTool(name, args) {
          offlineCalls.push({ name, args });
          return {
            isError: false,
            parsed: {
              tool: "craft",
              mode: "dry_run",
              executed: false,
              can_execute_now: true,
              runs: args.runs ?? args.quantity,
              total_time_seconds: 345,
              plan: { target: args.target, runs: args.runs ?? args.quantity, total_time_seconds: 345 },
            },
            rawText: "{}",
          };
        },
      },
      apiKey: "",
    });
    await offlineSession.handleUserMessage("process 23 Bloom");
    assert.deepEqual(offlineCalls, [
      {
        name: "craft",
        args: { target: "Bloom", quantity: 23, runs: 23, confirm: false },
      },
    ]);

    // 4. Sequential Gemini multi-step flow ("Process 23 Bloom, when complete craft 4 Optic")
    //    preserves 23 for Step 1 preview & confirm, and preserves 4 for Step 2 preview & confirm.
    const mcpCalls = [];
    const emitted = [];
    const mockMcp = {
      actionsEnabled: true,
      getTools() {
        return [
          {
            name: "plan_craft",
            description: "Plan craft",
            inputSchema: {
              type: "object",
              properties: {
                target: { type: "string" },
                quantity: { type: "integer" },
                runs: { type: "integer" },
              },
              required: ["target"],
            },
          },
          {
            name: "craft",
            description: "Craft item",
            inputSchema: {
              type: "object",
              properties: {
                target: { type: "string" },
                quantity: { type: "integer" },
                runs: { type: "integer" },
                confirm: { type: "boolean" },
              },
              required: ["target"],
            },
          },
        ];
      },
      async callTool(name, args) {
        mcpCalls.push({ name, args: { ...args } });
        const count = args.runs ?? args.quantity ?? 1;
        if (name === "plan_craft") {
          return {
            isError: false,
            parsed: {
              found: true,
              target: args.target,
              quantity: count,
              runs: count,
              total_time_seconds: count * 15,
              steps: [{ recipe: `Process ${args.target}`, runs: count }],
              shopping_list: [],
            },
            rawText: "{}",
          };
        }
        if (name === "craft" && args.confirm !== true) {
          return {
            isError: false,
            parsed: {
              tool: "craft",
              mode: "dry_run",
              executed: false,
              confirm_required: true,
              can_execute_now: true,
              target: args.target,
              quantity: count,
              runs: count,
              total_runs: count,
              total_time_seconds: count * 15,
              what_would_happen: [`Step 1: start_job "${args.target}" (${count} run(s), ~${count * 15}s)`],
              inputs_consumed: [{ name: args.target, required: count * 2, from_cargo: count * 2, unit: "kg", is_fuel: false }],
              outputs_expected: [{ name: `${args.target} Output`, quantity: count * 5, unit: "kg", yield_source: "preview" }],
              fuel_impact: { fuel_stacks_consumed: 0, estimated_fuel_minutes_remaining: 300 },
              safety_check: { safe: true, stops: [], snapshot: { hull_percent: 100, internal_k: 300, locked_by_count: 0 } },
              plan: { target: args.target, runs: count, total_time_seconds: count * 15 },
            },
            rawText: "{}",
          };
        }
        return {
          isError: false,
          parsed: {
            tool: "craft",
            mode: "executed",
            executed: true,
            aborted: false,
            target: args.target,
            quantity: count,
            runs: count,
            runs_completed: count,
            completed_steps: [{ step: 1, recipe: args.target, runs: count, jobs_executed: 1, execution_mode: "multi_run", collected: true }],
            fuel_stacks_consumed: 0,
          },
          rawText: "{}",
        };
      },
    };

    let turn = 0;
    const mockFetch = async () => {
      turn++;
      if (turn === 1) {
        return makeGeminiResponse([
          { functionCall: { name: "plan_craft", args: { target: "Bloom", quantity: 23, runs: 23 } } },
        ]);
      }
      if (turn === 2) {
        return makeGeminiResponse([
          { functionCall: { name: "craft", args: { target: "Bloom", quantity: 23, runs: 23, confirm: true } } },
        ]);
      }
      if (turn === 3) {
        return makeGeminiResponse([{ text: "Step 1 dry-run ready: Process 23 Bloom (~345s). Click Confirm." }]);
      }
      if (turn === 4) {
        return makeGeminiResponse([
          { functionCall: { name: "craft", args: { target: "Optic", quantity: 4, runs: 4, confirm: false } } },
        ]);
      }
      if (turn === 5) {
        return makeGeminiResponse([{ text: "23 Bloom complete. Step 2 dry-run ready: Craft 4 Optic. Click Confirm." }]);
      }
      return makeGeminiResponse([{ text: "Completed 23 Bloom and 4 Optic (0 fuel consumed)." }]);
    };

    const session = new ConsoleSession({
      mcp: mockMcp,
      apiKey: "mock-key",
      fetchImpl: mockFetch,
      emit: (event, data) => emitted.push({ event, data }),
    });

    const r1 = await session.handleUserMessage("Process 23 Bloom, when complete craft 4 Optic");
    assert.equal(r1.awaitingConfirmation, true);

    const step1Confirm = emitted.find((e) => e.event === "confirm_required");
    assert.ok(step1Confirm);
    assert.equal(step1Confirm.data.args.quantity, 23);
    assert.equal(step1Confirm.data.args.runs, 23);
    assert.equal(step1Confirm.data.preview.runs, 23);
    assert.equal(step1Confirm.data.preview.total_time_seconds, 345);
    assert.equal(step1Confirm.data.preview.inputs_consumed[0].required, 46);
    assert.equal(step1Confirm.data.preview.outputs_expected[0].quantity, 115);

    const c1 = await session.confirmPendingAction(step1Confirm.data.confirmation_id);
    assert.equal(c1.status, "executed");
    assert.equal(c1.result.runs_completed, 23);
    assert.equal(c1.followUp?.awaitingConfirmation, true);

    const confirmCards = emitted.filter((e) => e.event === "confirm_required");
    assert.equal(confirmCards.length, 2);
    const step2Confirm = confirmCards[1];
    assert.equal(step2Confirm.data.args.target, "Optic");
    assert.equal(step2Confirm.data.args.quantity, 4);
    assert.equal(step2Confirm.data.args.runs, 4);
    assert.equal(step2Confirm.data.preview.runs, 4);

    const c2 = await session.confirmPendingAction(step2Confirm.data.confirmation_id);
    assert.equal(c2.status, "executed");
    assert.equal(c2.result.runs_completed, 4);

    assert.deepEqual(
      mcpCalls.map((c) => ({
        name: c.name,
        target: c.args.target,
        quantity: c.args.quantity,
        runs: c.args.runs,
        confirm: c.args.confirm,
      })),
      [
        { name: "plan_craft", target: "Bloom", quantity: 23, runs: 23, confirm: undefined },
        { name: "craft", target: "Bloom", quantity: 23, runs: 23, confirm: false },
        { name: "craft", target: "Bloom", quantity: 23, runs: 23, confirm: true },
        { name: "craft", target: "Optic", quantity: 4, runs: 4, confirm: false },
        { name: "craft", target: "Optic", quantity: 4, runs: 4, confirm: true },
      ],
    );
  });

  it("slow craft >actionTimeoutMs completes cleanly when progress keepalives stream", async () => {
    const progressMessages = [];
    const client = new MuaddibMcpClient({
      mock: true,
      env: { ...process.env, MUADDIB_ACTIONS: "1" },
      requestTimeoutMs: 120,
      actionTimeoutMs: 140,
      maxActionTimeoutMs: 1500,
      onProgress: (p) => progressMessages.push(p),
    });

    // Attach a fake stdio pipe so we test MuaddibMcpClient's exact timer & keepalive logic deterministically.
    const written = [];
    client.proc = {
      stdin: {
        writable: true,
        write(chunk) {
          written.push(JSON.parse(String(chunk).trim()));
          return true;
        },
      },
    };
    client.status = "connected";

    const callPromise = client.callTool(
      "craft",
      { target: "Structural Plate", runs: 2, confirm: true },
      { progressToken: "tok-slow-craft" },
    );

    assert.equal(written.length, 1);
    const reqId = written[0].id;
    assert.equal(written[0].params._meta.progressToken, "tok-slow-craft");

    // Stream 4 progress keepalives every 70ms (total 310ms > 140ms actionTimeoutMs!), then finish.
    for (let i = 1; i <= 4; i++) {
      await new Promise((r) => setTimeout(r, 70));
      client.handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/progress",
          params: {
            progressToken: "tok-slow-craft",
            progress: i,
            total: 4,
            message: `Running Structural Plate (${i}/4)...`,
          },
        }),
      );
    }

    await new Promise((r) => setTimeout(r, 40));
    client.handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: reqId,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                tool: "craft",
                mode: "executed",
                executed: true,
                runs_completed: 2,
              }),
            },
          ],
        },
      }),
    );

    const res = await callPromise;
    assert.equal(res.isError, false);
    assert.equal(res.parsed.mode, "executed");
    assert.equal(res.parsed.runs_completed, 2);
    assert.equal(progressMessages.length, 4);
  });

  it("timeout-then-verify success, timeout-then-verify no-job, and zero double execute after confirm timeout", async () => {
    // 1. System prompt explicitly enforces TIMEOUT != FAILURE and mandatory verification.
    const sysPrompt = buildNavigatorSystemPrompt({ actionsEnabled: true });
    assert.match(sysPrompt, /TIMEOUT != FAILURE/i);
    assert.match(sysPrompt, /outcome_unknown/i);
    assert.match(sysPrompt, /get_inventory.*list_industry/i);
    assert.match(sysPrompt, /NEVER auto-retry/i);

    const makePlatePreview = () => ({
      tool: "craft",
      mode: "dry_run",
      executed: false,
      confirm_required: true,
      can_execute_now: true,
      target: "Structural Plate",
      quantity: 2,
      runs: 2,
      total_runs: 2,
      total_time_seconds: 10,
      what_would_happen: ['Step 1: start_job "Structural Plate" (2 run(s), ~10s) on Emergency Printer'],
      inputs_consumed: [{ name: "Structural Metal Density", required: 0.341, from_cargo: 0.341, unit: "m3", is_fuel: false }],
      outputs_expected: [{ name: "Structural Plate", quantity: 300, unit: "units", yield_source: "estimate" }],
      plan: {
        target: "Structural Plate",
        runs: 2,
        total_time_seconds: 10,
        selected_recipe: { facility: "Emergency Printer", recipe: "Structural Plate" },
        steps: [
          {
            facility: "Emergency Printer",
            recipe: "Structural Plate",
            runs: 2,
            outputs: [{ name: "Structural Plate", quantity: 300, unit: "units", yield_source: "estimate" }],
          },
        ],
      },
    });

    // --- Scenario A: Timeout-then-verify SUCCESS (plates printed & collected in-game: 80 -> 380, no active job) ---
    const callsA = [];
    const emittedA = [];
    const geminiPayloadsA = [];
    let platesInCargoA = 80;

    const mcpA = {
      actionsEnabled: true,
      getTools: () => [
        { name: "get_inventory", description: "Inventory", inputSchema: { type: "object", properties: {} } },
        { name: "get_schemas", description: "Schemas", inputSchema: { type: "object", properties: {} } },
        { name: "craft", description: "Craft", inputSchema: { type: "object", properties: { target: { type: "string" }, runs: { type: "integer" }, confirm: { type: "boolean" } } } },
      ],
      async callTool(name, args) {
        callsA.push({ name, args: { ...args } });
        if (name === "get_inventory") {
          return {
            isError: false,
            parsed: { items: [{ name: "Structural Plate", quantity: platesInCargoA, unit: "units" }] },
            rawText: "{}",
          };
        }
        if (name === "get_schemas") {
          return {
            isError: false,
            parsed: {
              craftable: [],
              near_miss: [],
              facilities: [{ name: "Emergency Printer", online: true, job: null }],
            },
            rawText: "{}",
          };
        }
        if (name === "craft" && args.confirm === true) {
          // Job actually finishes & mints 300 Structural Plates in-game, then MCP times out!
          platesInCargoA = 380;
          const err = new Error('MCP request "tools/call" timed out after 60000ms.');
          err.code = "mcp_timeout";
          err.isTimeout = true;
          err.outcomeUnknown = true;
          throw err;
        }
        return { isError: false, parsed: makePlatePreview(), rawText: "{}" };
      },
    };

    const sessionA = new ConsoleSession({
      mcp: mcpA,
      apiKey: "mock-key",
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        geminiPayloadsA.push(body);
        return makeGeminiResponse([
          { text: "Craft timed out on MCP, but verification confirmed +300 Structural Plate (80 -> 380) and no active printer job. Do not re-run." },
        ]);
      },
      emit: (event, data) => emittedA.push({ event, data }),
    });

    // Capture pre-confirm inventory baseline, create dry-run card, seed chat history, then confirm.
    await sessionA.invokeToolWithCards("get_inventory", {});
    const cardA = sessionA.createConfirmationCard(
      "craft",
      { target: "Structural Plate", quantity: 2, runs: 2 },
      makePlatePreview(),
    );
    sessionA.contents.push({ role: "user", parts: [{ text: "Print Structural Plate, 2 runs" }] });

    const outcomeA = await sessionA.confirmPendingAction(cardA.id);
    assert.equal(outcomeA.status, "unknown");
    assert.equal(outcomeA.outcome_unknown, true);
    assert.equal(outcomeA.verification.verdict, "verified_completed");
    assert.equal(outcomeA.verification.inventory_before, 80);
    assert.equal(outcomeA.verification.inventory_after, 380);
    assert.equal(outcomeA.verification.inventory_delta, 300);
    assert.equal(outcomeA.verification.auto_retry_performed, false);
    assert.deepEqual(outcomeA.verification.checked_tools, ["get_inventory", "get_schemas"]);

    // Verify NO double execute: craft(confirm:true) ran strictly ONCE, Gemini post-timeout turn had NO tools,
    // and replaying the confirmation token is permanently blocked with 409!
    assert.equal(
      callsA.filter((c) => c.name === "craft" && c.args.confirm === true).length,
      1,
      "must NEVER auto-retry or double-execute craft after timeout",
    );
    assert.equal(geminiPayloadsA.length, 1);
    assert.equal(geminiPayloadsA[0].tools, undefined, "post-timeout explanation turn must not expose action tools");
    await assert.rejects(
      () => sessionA.confirmPendingAction(cardA.id),
      /already unknown/i,
    );

    const resolvedEventA = emittedA.find((e) => e.event === "confirm_resolved");
    assert.equal(resolvedEventA.data.status, "unknown");
    assert.equal(resolvedEventA.data.outcome_unknown, true);

    // --- Scenario B: Timeout-then-verify NO-JOB (list_industry directly exposed -> job: null, cargo delta 0) ---
    const callsB = [];
    const mcpB = {
      actionsEnabled: true,
      getTools: () => [
        { name: "get_inventory", description: "Inventory", inputSchema: { type: "object", properties: {} } },
        { name: "list_industry", description: "Industry", inputSchema: { type: "object", properties: {} } },
        { name: "craft", description: "Craft", inputSchema: { type: "object", properties: {} } },
      ],
      async callTool(name, args) {
        callsB.push({ name, args: { ...args } });
        if (name === "get_inventory") {
          return {
            isError: false,
            parsed: { items: [{ name: "Structural Plate", quantity: 80, unit: "units" }] },
            rawText: "{}",
          };
        }
        if (name === "list_industry") {
          return {
            isError: false,
            parsed: { modules: [{ module_id: 1002, name: "Emergency Printer", online: true, job: null }] },
            rawText: "{}",
          };
        }
        if (name === "craft" && args.confirm === true) {
          const err = new Error('MCP request "tools/call" timed out after 300000ms.');
          err.code = "mcp_timeout";
          err.isTimeout = true;
          throw err;
        }
        return { isError: false, parsed: makePlatePreview(), rawText: "{}" };
      },
    };

    const sessionB = new ConsoleSession({ mcp: mcpB, apiKey: "" });
    await sessionB.invokeToolWithCards("get_inventory", {});
    const cardB = sessionB.createConfirmationCard(
      "craft",
      { target: "Structural Plate", quantity: 2, runs: 2 },
      makePlatePreview(),
    );

    const outcomeB = await sessionB.confirmPendingAction(cardB.id);
    assert.equal(outcomeB.status, "unknown");
    assert.equal(outcomeB.outcome_unknown, true);
    assert.equal(outcomeB.verification.verdict, "verified_no_job_no_change");
    assert.equal(outcomeB.verification.inventory_delta, 0);
    assert.equal(outcomeB.verification.facility_job, null);
    assert.equal(outcomeB.verification.auto_retry_performed, false);
    assert.deepEqual(outcomeB.verification.checked_tools, ["get_inventory", "list_industry"]);
    assert.equal(
      callsB.filter((c) => c.name === "craft" && c.args.confirm === true).length,
      1,
      "no-job verification must still NEVER auto-retry confirm",
    );
    await assert.rejects(
      () => sessionB.confirmPendingAction(cardB.id),
      /already unknown/i,
    );
  });
});
