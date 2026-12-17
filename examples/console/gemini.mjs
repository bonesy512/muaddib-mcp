import crypto from "node:crypto";
import { ACTION_TOOL_NAMES } from "./mcp-client.mjs";

export const DEFAULT_GEMINI_MODEL = "gemini-2.5-flash";

/**
 * Navigator system prompt enforcing Muad'Dib's trust rules and sequential
 * preview -> human confirm workflow.
 */
export function buildNavigatorSystemPrompt({ actionsEnabled }) {
  const actionBlock = actionsEnabled
    ? [
        "ACTION SAFETY PROTOCOL (MUADDIB_ACTIONS=1):",
        "- Action tools (`craft`, `raise_shield`, `mine`) are enabled ONLY in dry-run preview mode for you.",
        "- You MUST ALWAYS call action tools with `confirm: false` to produce a dry-run preview card for the pilot.",
        "- NEVER pass `confirm: true` — the server enforces this in code and ONLY the human pilot's Confirm button in the UI executes an action.",
        "- For multi-step requests (e.g. 'Process 23 Bloom, when complete craft 4 Optic'):",
        "  1. First inspect schemas/cargo (`plan_craft`, `get_schemas`, `get_inventory`) to map the exact sequence with each step's exact requested quantity/runs.",
        "  2. Call ONLY Step 1's action dry-run (`confirm: false`) with its EXACT requested `quantity` and `runs` (e.g. `quantity: 23, runs: 23`), present the scaled preview clearly, and STOP to let the pilot click Confirm or Cancel.",
        "  3. Once the pilot confirms and Step 1 completes (you will receive the completion report), verify the new state and then call ONLY Step 2's dry-run (`confirm: false`) preserving Step 2's EXACT requested `quantity` and `runs` (e.g. `quantity: 4, runs: 4`) for human confirmation.",
        "  4. Never skip previews, never drop quantities to 1, and never claim an action ran before the pilot confirms it.",
      ].join("\n")
    : [
        "READ-ONLY MODE (MUADDIB_ACTIONS is OFF):",
        "- You have ONLY read-only observation and planning tools.",
        "- Never claim you can execute crafting, shield toggles, mining, or flight actions while actions are disabled.",
        "- Guide the pilot with concrete plans, checklists, and exact alerts they can act on in-game.",
      ].join("\n");

  return [
    "You are Muad'Dib — EVE Frontier ship navigator copilot. Tagline: 'It sees. It warns. It never flies your ship.'",
    "",
    "CORE RULES:",
    "- Never fabricate telemetry, yields, fuel hours, or ship status. Always call Muad'Dib tools to read live state before answering.",
    "- Put critical safety alerts first (hostile locks/attacks, overheat, low fuel, low hull, cargo overflow).",
    "- Preserve `[estimate]` labels for fuel runway, shield endurance, and non-previewed yields, and state missing telemetry honestly.",
    "- Cargo stacks marked `is_fuel: true` are NEVER crafting ingredients and NEVER jettison candidates.",
    "- QUANTITY & RUNS PRESERVATION (MANDATORY):",
    "  * Always preserve explicit quantities and run counts stated by the pilot (e.g., 'process 23 Bloom' -> pass `quantity: 23, runs: 23` to `plan_craft` and `craft`; 'craft 5 Optic' -> pass `quantity: 5`). NEVER default to `1` when the pilot stated an amount.",
    "  * When the pilot says 'all' (e.g., 'process all Bloom', 'craft all remaining Optic'), NEVER default to `1`. First inspect non-fuel cargo via `get_inventory` / `get_schemas` (excluding `is_fuel: true` stacks) to compute the exact maximum run count covered by non-fuel cargo, state that computed count explicitly, and pass that exact integer as `quantity` and `runs`.",
    "  * In sequential multi-step requests, preserve EVERY step's explicit quantity or computed 'all' count from planning through each step's dry-run preview.",
    "- Keep responses concise, grounded in returned tool data, and structured for a pilot flying in space.",
    "",
    actionBlock,
  ].join("\n");
}

const SUPPORTED_SCHEMA_KEYS = new Set([
  "type",
  "description",
  "enum",
  "properties",
  "required",
  "items",
]);

/**
 * Sanitizes MCP tool JSON Schemas into Gemini REST `functionDeclarations` format.
 */
export function sanitizeSchemaForGemini(schema) {
  if (!schema || typeof schema !== "object") {
    return { type: "object", properties: {} };
  }
  const out = {};
  for (const [key, val] of Object.entries(schema)) {
    if (!SUPPORTED_SCHEMA_KEYS.has(key)) continue;
    if (key === "properties" && val && typeof val === "object") {
      const props = {};
      for (const [pName, pSchema] of Object.entries(val)) {
        props[pName] = sanitizeSchemaForGemini(pSchema);
      }
      out.properties = props;
    } else if (key === "items" && val && typeof val === "object") {
      out.items = sanitizeSchemaForGemini(val);
    } else if (key === "type" && Array.isArray(val)) {
      const first = val.find((t) => t !== "null") ?? "string";
      out.type = String(first);
    } else {
      out[key] = val;
    }
  }
  if (!out.type) {
    out.type = out.properties ? "object" : "string";
  }
  return out;
}

/**
 * Filters MCP tools for the model: hides action tools completely when
 * `actionsEnabled` is false, and formats them as Gemini `functionDeclarations`.
 */
export function buildGeminiToolDeclarations(mcpTools, { actionsEnabled }) {
  const allowed = (mcpTools ?? []).filter(
    (t) => actionsEnabled || !ACTION_TOOL_NAMES.has(t.name),
  );
  return allowed.map((t) => ({
    name: t.name,
    description: t.description || t.title || t.name,
    parameters: sanitizeSchemaForGemini(t.inputSchema),
  }));
}

/**
 * Server-side safety gate for model-initiated tool calls:
 * - Blocks action tools when MUADDIB_ACTIONS is off.
 * - Forces `confirm: false` on every model-initiated action call so the LLM
 *   can NEVER execute an action without the human pilot clicking Confirm.
 */
export function enforceModelToolPolicy(name, rawArgs, { actionsEnabled }) {
  const args =
    rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
      ? { ...rawArgs }
      : {};

  if (ACTION_TOOL_NAMES.has(name)) {
    if (!actionsEnabled) {
      return {
        allowed: false,
        reason: `Action tool "${name}" is hidden and blocked because MUADDIB_ACTIONS is off.`,
      };
    }
    const strippedConfirm = args.confirm === true;
    args.confirm = false;
    return {
      allowed: true,
      isAction: true,
      strippedConfirm,
      args,
    };
  }

  return {
    allowed: true,
    isAction: false,
    strippedConfirm: false,
    args,
  };
}

/**
 * Summarizes tool results into a compact one-line string for UI tool cards.
 */
export function summarizeToolResult(name, parsed, isError) {
  if (isError || parsed?.error) {
    const code = parsed?.error?.code ?? (parsed?.aborted ? "aborted" : "error");
    const msg =
      parsed?.error?.message ??
      parsed?.abort_reason ??
      (Array.isArray(parsed?.blocking_reasons) ? parsed.blocking_reasons[0] : null) ??
      parsed?.note ??
      parsed?.text ??
      "Tool returned an error.";
    return `${code}: ${msg}`;
  }
  if (!parsed || typeof parsed !== "object") {
    return "OK";
  }
  switch (name) {
    case "get_status": {
      const alerts = Array.isArray(parsed.alerts) ? parsed.alerts.length : 0;
      const hull = parsed.ship?.hull_percent ?? "?";
      const fuel = parsed.ship?.fuel_hours_remaining ?? "?";
      return `Hull ${hull}%, fuel ~${fuel}h [est], ${alerts} alert(s)`;
    }
    case "risk_forecast":
      return `Risk ${parsed.score ?? "?"}/100 (${parsed.band ?? "?"}, ${parsed.confidence ?? "?"} confidence)`;
    case "get_ship_state":
      return `Hull ${parsed.hull_percent ?? "?"}%, cargo ${parsed.cargo?.used_m3 ?? "?"}/${parsed.cargo?.capacity_m3 ?? "?"} m³`;
    case "get_inventory":
      return `${Array.isArray(parsed.items) ? parsed.items.length : 0} stack(s)${parsed.truncated ? " (truncated)" : ""}`;
    case "get_schemas":
      return `${Array.isArray(parsed.craftable) ? parsed.craftable.length : 0} craftable, ${Array.isArray(parsed.near_miss) ? parsed.near_miss.length : 0} near-miss`;
    case "plan_craft":
      return parsed.found
        ? `${parsed.runs ?? parsed.steps?.reduce((s, st) => s + (st.runs ?? 0), 0) ?? 1} run(s) across ${parsed.steps?.length ?? 0} step(s), ${parsed.shopping_list?.length ?? 0} to gather, ~${parsed.total_time_seconds ?? 0}s`
        : `No recipe matched "${parsed.target ?? ""}"`;
    case "safe_to_log_off":
      return `Verdict: ${String(parsed.verdict ?? "unknown").toUpperCase()} (${parsed.offline_hours ?? 8}h)`;
    case "advise":
      return parsed.summary || `${parsed.actions?.length ?? 0} ranked action(s)`;
    case "get_briefing":
      return parsed.headline || "Daily briefing ready";
    case "craft":
      if (parsed.mode === "dry_run") {
        const runs = parsed.runs ?? parsed.plan?.runs ?? parsed.quantity ?? 1;
        const secs = parsed.total_time_seconds ?? parsed.plan?.total_time_seconds;
        const timePart = typeof secs === "number" ? `, ~${secs}s` : "";
        return `DRY-RUN: ${parsed.plan?.target ?? parsed.target ?? "craft"} × ${runs} run(s)${timePart} (${parsed.can_execute_now ? "ready for confirm" : "blocked"})`;
      }
      if (parsed.mode === "executed" && !parsed.aborted) {
        const runsDone = parsed.runs_completed ?? parsed.runs ?? parsed.quantity ?? 1;
        const totalJobs = Array.isArray(parsed.completed_steps)
          ? parsed.completed_steps.reduce((acc, s) => acc + (s.jobs_executed ?? 1), 0)
          : 1;
        const mode = parsed.completed_steps?.some((s) => s.execution_mode === "sequential")
          ? "sequential"
          : "multi-run";
        return `EXECUTED: ${runsDone} run(s) across ${totalJobs} ${mode} job(s), 0 fuel consumed`;
      }
      if (parsed.aborted || parsed.executed === false) {
        const reason =
          parsed.abort_reason ||
          (Array.isArray(parsed.blocking_reasons) && parsed.blocking_reasons[0]) ||
          parsed.note ||
          "Execution stopped before completion.";
        return `FAILED: ${reason}`;
      }
      return `Mode: ${parsed.mode ?? "unknown"}`;
    case "raise_shield":
      if (parsed.mode === "dry_run") {
        return `DRY-RUN: raise_shield (${parsed.can_execute_now ? "ready" : "blocked"})`;
      }
      if (parsed.aborted || parsed.executed === false) {
        const reason =
          parsed.abort_reason ||
          (Array.isArray(parsed.blocking_reasons) && parsed.blocking_reasons[0]) ||
          parsed.note ||
          "Shield activation did not execute.";
        return `FAILED: ${reason}`;
      }
      return `Mode: ${parsed.mode ?? "unknown"}`;
    case "mine":
      return "PREVIEW-ONLY: mine never auto-executes in v2";
    default:
      return `${Object.keys(parsed).length} field(s) returned`;
  }
}

/**
 * Calls the Gemini REST `generateContent` endpoint using native fetch.
 * API key stays strictly server-side in memory/env and is NEVER exposed to clients.
 */
export async function callGeminiGenerateContent({
  apiKey,
  model = DEFAULT_GEMINI_MODEL,
  systemPrompt,
  contents,
  functionDeclarations,
  fetchImpl = globalThis.fetch,
}) {
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is not set.");
  }
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const body = {
    systemInstruction: { parts: [{ text: systemPrompt }] },
    contents,
    ...(functionDeclarations.length > 0
      ? { tools: [{ functionDeclarations }] }
      : {}),
    generationConfig: {
      temperature: 0.2,
    },
  };

  const res = await fetchImpl(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    // Scrub key if anything ever echoed it back (belt and suspenders).
    const safeErr = errBody.replaceAll(apiKey, "[REDACTED]").slice(0, 400);
    throw new Error(`Gemini API HTTP ${res.status}: ${safeErr}`);
  }

  return res.json();
}

/**
 * Conversational session coordinator managing chat history, Gemini tool-calling
 * loops, one-time human confirmation tokens, and deterministic offline commands.
 */
export class ConsoleSession {
  constructor(options) {
    this.mcp = options.mcp;
    this.apiKey = options.apiKey ?? "";
    this.model = options.model ?? DEFAULT_GEMINI_MODEL;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.emit = options.emit ?? (() => {});
    this.maxToolLoops = options.maxToolLoops ?? 8;

    this.contents = [];
    this.pendingConfirmations = new Map();
    this.messages = [];
    this.busy = false;
  }

  get actionsEnabled() {
    return this.mcp.actionsEnabled;
  }

  get geminiConfigured() {
    return Boolean(this.apiKey && this.apiKey.trim().length > 0);
  }

  reset() {
    this.contents = [];
    this.pendingConfirmations.clear();
    this.messages = [];
  }

  recordChatMessage(role, text, meta = {}) {
    const msg = {
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      role,
      text,
      ...meta,
    };
    this.messages.push(msg);
    if (this.messages.length > 200) this.messages.shift();
    this.emit("chat_message", msg);
    return msg;
  }

  createConfirmationCard(tool, args, preview) {
    const id = crypto.randomUUID();
    const record = {
      id,
      tool,
      args: { ...args, confirm: false },
      preview,
      status: "pending",
      createdAt: new Date().toISOString(),
    };
    this.pendingConfirmations.set(id, record);
    this.emit("confirm_required", {
      confirmation_id: id,
      tool,
      args: record.args,
      preview,
      can_execute_now:
        Boolean(preview?.can_execute_now) &&
        preview?.mode === "dry_run" &&
        tool !== "mine",
      preview_only: tool === "mine" || preview?.mode === "preview_only",
      created_at: record.createdAt,
    });
    return record;
  }

  async invokeToolWithCards(name, args, { allowConfirmed = false } = {}) {
    let finalArgs = { ...(args ?? {}) };
    if (!allowConfirmed) {
      const policy = enforceModelToolPolicy(name, finalArgs, {
        actionsEnabled: this.actionsEnabled,
      });
      if (!policy.allowed) {
        const denied = {
          isError: true,
          parsed: {
            error: {
              code: "permission_denied",
              message: policy.reason,
              retryable: false,
            },
          },
          rawText: JSON.stringify({
            error: {
              code: "permission_denied",
              message: policy.reason,
              retryable: false,
            },
          }),
        };
        const callId = crypto.randomUUID();
        this.emit("tool_call", { id: callId, name, args: finalArgs });
        this.emit("tool_result", {
          id: callId,
          name,
          args: finalArgs,
          isError: true,
          summary: summarizeToolResult(name, denied.parsed, true),
          result: denied.parsed,
        });
        return { ...denied, confirmation: null, strippedConfirm: false };
      }
      finalArgs = policy.args;
    }

    const callId = crypto.randomUUID();
    this.emit("tool_call", { id: callId, name, args: finalArgs });
    let res;
    try {
      res = await this.mcp.callTool(name, finalArgs, { progressToken: callId });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const errPayload = {
        error: {
          code: "tool_error",
          message,
          retryable: false,
        },
      };
      res = {
        isError: true,
        parsed: errPayload,
        rawText: JSON.stringify(errPayload),
      };
    }
    const isError = Boolean(
      res.isError ||
        res.parsed?.error ||
        (allowConfirmed && (res.parsed?.aborted === true || res.parsed?.executed === false)),
    );
    const summary = summarizeToolResult(name, res.parsed, isError);
    this.emit("tool_result", {
      id: callId,
      name,
      args: finalArgs,
      isError,
      summary,
      result: res.parsed,
    });

    let confirmation = null;
    if (
      !allowConfirmed &&
      !isError &&
      ACTION_TOOL_NAMES.has(name) &&
      (res.parsed?.mode === "dry_run" || res.parsed?.mode === "preview_only")
    ) {
      confirmation = this.createConfirmationCard(name, finalArgs, res.parsed);
    }

    return { ...res, isError, confirmation };
  }

  /**
   * Handles a pilot chat message. Uses Gemini function calling when
   * GEMINI_API_KEY is configured, or deterministic offline slash/quick commands
   * so `--mock` demos work even without an API key.
   */
  async handleUserMessage(userText) {
    const trimmed = String(userText ?? "").trim();
    if (!trimmed) {
      throw new Error("Message cannot be empty.");
    }
    this.recordChatMessage("user", trimmed);

    if (!this.geminiConfigured) {
      return this.handleOfflineCommand(trimmed);
    }

    this.contents.push({ role: "user", parts: [{ text: trimmed }] });
    return this.runGeminiLoop();
  }

  async runGeminiLoop() {
    const systemPrompt = buildNavigatorSystemPrompt({
      actionsEnabled: this.actionsEnabled,
    });
    const functionDeclarations = buildGeminiToolDeclarations(
      this.mcp.getTools(),
      { actionsEnabled: this.actionsEnabled },
    );

    let awaitingHumanConfirmation = false;
    let finalAssistantText = "";

    for (let step = 0; step < this.maxToolLoops; step++) {
      const response = await callGeminiGenerateContent({
        apiKey: this.apiKey,
        model: this.model,
        systemPrompt,
        contents: this.contents,
        functionDeclarations,
        fetchImpl: this.fetchImpl,
      });

      const candidate = response?.candidates?.[0];
      const parts = Array.isArray(candidate?.content?.parts)
        ? candidate.content.parts
        : [];
      if (parts.length > 0) {
        this.contents.push({ role: "model", parts });
      }

      const textParts = parts
        .filter((p) => typeof p?.text === "string" && p.text.trim().length > 0)
        .map((p) => p.text.trim());
      const functionCalls = parts
        .filter((p) => p?.functionCall && typeof p.functionCall.name === "string")
        .map((p) => p.functionCall);

      if (functionCalls.length === 0) {
        finalAssistantText =
          textParts.join("\n\n") ||
          "No response returned from Gemini. Try rephrasing or refreshing telemetry.";
        this.recordChatMessage("assistant", finalAssistantText);
        return { text: finalAssistantText, awaitingConfirmation: awaitingHumanConfirmation };
      }

      const responseParts = [];
      for (const fc of functionCalls) {
        if (awaitingHumanConfirmation && ACTION_TOOL_NAMES.has(fc.name)) {
          // Enforce sequential confirmation: only one dry-run preview card at a time.
          responseParts.push({
            functionResponse: {
              name: fc.name,
              response: {
                deferred: true,
                note: "A prior action dry-run is already awaiting pilot confirmation in the UI. Wait for that step to finish before previewing the next step.",
              },
            },
          });
          continue;
        }

        const outcome = await this.invokeToolWithCards(fc.name, fc.args ?? {}, {
          allowConfirmed: false,
        });
        if (outcome.confirmation) {
          awaitingHumanConfirmation = true;
        }
        responseParts.push({
          functionResponse: {
            name: fc.name,
            response: outcome.confirmation
              ? {
                  result: outcome.parsed,
                  awaiting_human_confirmation: true,
                  confirmation_id: outcome.confirmation.id,
                  instruction:
                    "Dry-run preview card rendered in UI. Summarize the preview concisely and STOP — wait for the pilot to click Confirm or Cancel.",
                }
              : { result: outcome.parsed },
          },
        });
      }

      this.contents.push({ role: "user", parts: responseParts });

      if (awaitingHumanConfirmation) {
        // Give Gemini one final text-only turn to explain the preview cleanly, with no more tool calls.
        const summaryRes = await callGeminiGenerateContent({
          apiKey: this.apiKey,
          model: this.model,
          systemPrompt,
          contents: this.contents,
          functionDeclarations: [],
          fetchImpl: this.fetchImpl,
        });
        const sumParts = Array.isArray(summaryRes?.candidates?.[0]?.content?.parts)
          ? summaryRes.candidates[0].content.parts
          : [];
        if (sumParts.length > 0) {
          this.contents.push({ role: "model", parts: sumParts });
        }
        finalAssistantText =
          sumParts
            .filter((p) => typeof p?.text === "string" && p.text.trim().length > 0)
            .map((p) => p.text.trim())
            .join("\n\n") ||
          "Dry-run preview ready above. Review the details and click Confirm or Cancel.";
        this.recordChatMessage("assistant", finalAssistantText);
        return { text: finalAssistantText, awaitingConfirmation: true };
      }
    }

    finalAssistantText =
      "Stopped after reaching the tool-call loop limit for this turn. Ask again to continue.";
    this.recordChatMessage("assistant", finalAssistantText);
    return { text: finalAssistantText, awaitingConfirmation: awaitingHumanConfirmation };
  }

  /**
   * Explicit human confirmation handler (`POST /api/confirm`).
   * The ONLY code path allowed to pass `confirm: true` to Muad'Dib.
   */
  async confirmPendingAction(confirmationId) {
    if (!this.actionsEnabled) {
      const err = new Error("Actions are disabled (MUADDIB_ACTIONS is not set to 1).");
      err.statusCode = 403;
      throw err;
    }

    const record = this.pendingConfirmations.get(confirmationId);
    if (!record) {
      const err = new Error(`Unknown confirmation_id "${confirmationId}".`);
      err.statusCode = 404;
      throw err;
    }
    if (record.status !== "pending") {
      const err = new Error(
        `Confirmation "${confirmationId}" was already ${record.status} and cannot be replayed.`,
      );
      err.statusCode = 409;
      throw err;
    }
    if (record.tool === "mine" || record.preview?.mode === "preview_only") {
      record.status = "cancelled";
      this.emit("confirm_resolved", {
        confirmation_id: confirmationId,
        tool: record.tool,
        status: "refused",
        message: "mine is preview-only in Muad'Dib v2 and cannot execute.",
      });
      const err = new Error("mine is preview-only in Muad'Dib v2 and cannot execute.");
      err.statusCode = 400;
      throw err;
    }

    // Consume the one-time token immediately before executing.
    record.status = "confirmed";
    const confirmedArgs = { ...record.args, confirm: true };
    const outcome = await this.invokeToolWithCards(record.tool, confirmedArgs, {
      allowConfirmed: true,
    });
    const didFail = Boolean(
      outcome.isError ||
        outcome.parsed?.error ||
        outcome.parsed?.aborted === true ||
        outcome.parsed?.executed === false,
    );
    record.status = didFail ? "failed" : "executed";

    this.emit("confirm_resolved", {
      confirmation_id: confirmationId,
      tool: record.tool,
      status: record.status,
      result: outcome.parsed,
      summary: summarizeToolResult(record.tool, outcome.parsed, didFail),
    });

    const completionReport =
      `Pilot clicked Confirm for ${record.tool}(${JSON.stringify(record.args)}). ` +
      `Execution finished (${record.status}): ${JSON.stringify(outcome.parsed)}`;

    if (this.geminiConfigured && this.contents.length > 0) {
      // Feed the completion back so sequential requests ("Process Bloom, when complete craft XYZ")
      // report completion and preview the next step (still dry-run confirm:false!).
      this.contents.push({
        role: "user",
        parts: [
          {
            text:
              `${completionReport}\n\n` +
              "Report the completion outcome concisely to the pilot. If the pilot's original multi-step request has a remaining next step, run ONLY that next step's dry-run preview (confirm: false) now while preserving the pilot's exact requested quantity/runs (never defaulting an explicit amount or 'all' to 1), and await human confirmation.",
          },
        ],
      });
      const followUp = await this.runGeminiLoop();
      return {
        status: record.status,
        result: outcome.parsed,
        followUp,
      };
    }

    const summaryText = outcome.isError
      ? `Action ${record.tool} failed: ${summarizeToolResult(record.tool, outcome.parsed, true)}`
      : `Action ${record.tool} completed: ${summarizeToolResult(record.tool, outcome.parsed, false)}`;
    this.recordChatMessage("assistant", summaryText);
    return { status: record.status, result: outcome.parsed, followUp: null };
  }

  cancelPendingAction(confirmationId) {
    const record = this.pendingConfirmations.get(confirmationId);
    if (!record) {
      const err = new Error(`Unknown confirmation_id "${confirmationId}".`);
      err.statusCode = 404;
      throw err;
    }
    if (record.status !== "pending") {
      const err = new Error(
        `Confirmation "${confirmationId}" was already ${record.status}.`,
      );
      err.statusCode = 409;
      throw err;
    }
    record.status = "cancelled";
    this.emit("confirm_resolved", {
      confirmation_id: confirmationId,
      tool: record.tool,
      status: "cancelled",
      message: `Pilot cancelled ${record.tool}; nothing was executed.`,
    });
    if (this.contents.length > 0) {
      this.contents.push({
        role: "user",
        parts: [
          {
            text: `Pilot clicked Cancel on ${record.tool}(${JSON.stringify(record.args)}). Nothing was executed.`,
          },
        ],
      });
    }
    this.recordChatMessage(
      "assistant",
      `Cancelled ${record.tool}. Nothing was executed.`,
    );
    return { status: "cancelled" };
  }

  /**
   * Deterministic offline command router used when GEMINI_API_KEY is unset
   * so `--mock` demos still exercise real Muad'Dib tools and confirm cards.
   */
  async handleOfflineCommand(text) {
    const lower = text.toLowerCase();
    let tool = null;
    let args = {};

    if (/^\/?(briefing|morning briefing)\b/.test(lower)) {
      tool = "get_briefing";
    } else if (/^\/?(status|ship)\b/.test(lower)) {
      tool = "get_status";
    } else if (/^\/?(risk|risk forecast)\b/.test(lower)) {
      tool = "risk_forecast";
    } else if (/^\/?(logoff|safe to log off)\b/.test(lower)) {
      tool = "safe_to_log_off";
      args = { offline_hours: 8 };
    } else if (/^\/?(schemas|craftable)\b/.test(lower)) {
      tool = "get_schemas";
      args = { max_missing: 2 };
    } else if (/^\/?(inventory|cargo)\b/.test(lower)) {
      tool = "get_inventory";
    } else if (/^\/?plan(?:\s+craft)?\s+(.+)/i.test(text)) {
      const rest = text.replace(/^\/?plan(?:\s+craft)?\s+/i, "").trim();
      const qtyMatch = /^(\d+)\s+(.+)$/.exec(rest);
      const qty = qtyMatch ? Math.max(1, Number.parseInt(qtyMatch[1], 10)) : 1;
      const target = qtyMatch ? qtyMatch[2].trim() : rest;
      tool = "plan_craft";
      args = qtyMatch ? { target, quantity: qty, runs: qty } : { target, quantity: 1 };
    } else if (/^\/?(?:preview\s+)?(?:craft|process|refine)\s+(.+)/i.test(text)) {
      const rest = text.replace(/^\/?(?:preview\s+)?(?:craft|process|refine)\s+/i, "").trim();
      const qtyMatch = /^(\d+)\s+(.+)$/.exec(rest);
      const qty = qtyMatch ? Math.max(1, Number.parseInt(qtyMatch[1], 10)) : 1;
      const target = qtyMatch ? qtyMatch[2].trim() : rest;
      tool = "craft";
      args = qtyMatch
        ? { target, quantity: qty, runs: qty, confirm: false }
        : { target, quantity: 1, confirm: false };
    } else if (/^\/?(?:preview\s+)?raise[_ ]shield\b/i.test(lower)) {
      tool = "raise_shield";
      args = { confirm: false };
    } else {
      tool = "get_briefing";
    }

    const outcome = await this.invokeToolWithCards(tool, args, {
      allowConfirmed: false,
    });
    const summary = summarizeToolResult(tool, outcome.parsed, outcome.isError);
    const hint =
      "GEMINI_API_KEY is not set (running in local demo command mode). Set GEMINI_API_KEY in examples/console/.env for full conversational Gemini function calling.";
    const reply = outcome.confirmation
      ? `${summary}. Review the preview card above and click Confirm or Cancel.\n\n(${hint})`
      : `${summary}.\n\n(${hint})`;
    this.recordChatMessage("assistant", reply);
    return { text: reply, awaitingConfirmation: Boolean(outcome.confirmation) };
  }
}
