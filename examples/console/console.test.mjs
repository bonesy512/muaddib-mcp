import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ConsoleSession,
  buildGeminiToolDeclarations,
  enforceModelToolPolicy,
} from "./gemini.mjs";
import { ACTION_TOOL_NAMES } from "./mcp-client.mjs";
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
});
