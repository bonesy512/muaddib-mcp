import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { BridgeError, type Bridge, stripForbiddenFields } from "./bridge.js";
import { assertAllowedDownstreamTool } from "./downstream.js";

export const PLUGINS_ENV_VAR = "MUADDIB_PLUGINS";

const VALID_PLUGIN_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const VALID_TOOL_NAME = /^[a-z0-9][a-z0-9_-]{0,47}$/i;

const FORCED_READ_ONLY_ANNOTATIONS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const);

export interface PluginContext {
  readonly callDownstream: <T = unknown>(
    toolName: string,
    args?: Record<string, unknown>,
  ) => Promise<T>;
  readonly stripForbiddenFields: typeof stripForbiddenFields;
}

export interface PluginToolDefinition {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  handler: (
    ctx: PluginContext,
    args?: Record<string, unknown>,
  ) => unknown | Promise<unknown>;
}

export interface PluginModuleExport {
  name: string;
  tools: PluginToolDefinition[];
}

export interface PluginLoadOptions {
  /** Override opt-in flag (defaults to env[MUADDIB_PLUGINS] === "1"). */
  enabled?: boolean;
  /** Override environment object for testing. */
  env?: NodeJS.ProcessEnv;
  /** Override ~/.muaddib/plugins directory (e.g. temp dir in tests). */
  dir?: string;
  /** Optional stderr logger for isolated plugin load warnings. */
  logError?: (message: string) => void;
}

export interface LoadedPluginRecord {
  file: string;
  name: string;
  registeredTools: string[];
}

export interface PluginErrorRecord {
  file: string;
  error: string;
}

export interface PluginLoadResult {
  enabled: boolean;
  dir: string;
  dirExists: boolean;
  loaded: LoadedPluginRecord[];
  errors: PluginErrorRecord[];
  loadedCount: number;
  toolCount: number;
}

export interface PluginStatusSummary {
  enabled: boolean;
  dir: string;
  dirExists: boolean;
  loadedCount: number;
  toolCount: number;
  errorCount: number;
}

/**
 * Plugins are opt-in and OFF by default.
 * Enabled only when MUADDIB_PLUGINS=1 (or explicitly overridden in options).
 */
export function isPluginsEnabled(options: PluginLoadOptions = {}): boolean {
  if (typeof options.enabled === "boolean") {
    return options.enabled;
  }
  const env = options.env ?? process.env;
  const raw = env[PLUGINS_ENV_VAR];
  return typeof raw === "string" && raw.trim() === "1";
}

export function resolvePluginsDir(overrideDir?: string): string {
  if (overrideDir && overrideDir.trim()) {
    return path.resolve(overrideDir.trim());
  }
  return path.join(os.homedir(), ".muaddib", "plugins");
}

/**
 * Builds the strictly minimal, frozen PluginContext exposed to plugin handlers.
 * Exposes ONLY:
 * - callDownstream(name, args): enforced against the immutable 19-tool DOWNSTREAM_ALLOWLIST
 * - stripForbiddenFields(value): recursive identity/coordinate/marker sanitizer
 *
 * Never exposes Bridge internals, DownstreamClient, pairing keys, or process.env.
 */
export function createPluginContext(bridge: Bridge): PluginContext {
  const ctx: PluginContext = {
    async callDownstream<T = unknown>(
      toolName: string,
      args: Record<string, unknown> = {},
    ): Promise<T> {
      // First line of defense: enforce the immutable 19-tool allowlist.
      assertAllowedDownstreamTool(toolName);
      if (typeof bridge.callAllowlistedDownstream !== "function") {
        throw new BridgeError(
          "capability_unavailable",
          "Active bridge does not support allowlisted downstream calls for plugins.",
        );
      }
      const result = await bridge.callAllowlistedDownstream<T>(toolName, args);
      return stripForbiddenFields(result);
    },
    stripForbiddenFields,
  };
  return Object.freeze(ctx);
}

function isZodSchema(value: unknown): value is z.ZodTypeAny {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { safeParse?: unknown }).safeParse === "function"
  );
}

/**
 * Converts a plugin's optional `inputSchema` into a Zod raw shape accepted by
 * McpServer.registerTool. Accepts:
 * - omitted / `{}` -> `{}`
 * - Zod schema properties (e.g. `{ target: z.string() }`)
 * - plain JS descriptors (no zod import required in user plugins):
 *   `"string" | "number" | "boolean"` or `{ type: "string"|"number"|"boolean", optional?: boolean, description?: string }`
 */
function normalizePluginInputSchema(
  raw: Record<string, unknown> | undefined,
): Record<string, z.ZodTypeAny> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }

  const shape: Record<string, z.ZodTypeAny> = {};
  for (const [key, spec] of Object.entries(raw)) {
    if (isZodSchema(spec)) {
      shape[key] = spec;
      continue;
    }

    let typeName: string | undefined;
    let optional = false;
    let description: string | undefined;

    if (typeof spec === "string") {
      typeName = spec.toLowerCase();
    } else if (typeof spec === "object" && spec !== null) {
      const rec = spec as Record<string, unknown>;
      if (typeof rec.type === "string") typeName = rec.type.toLowerCase();
      if (rec.optional === true) optional = true;
      if (typeof rec.description === "string") description = rec.description;
    }

    let fieldSchema: z.ZodTypeAny;
    switch (typeName) {
      case "string":
        fieldSchema = z.string();
        break;
      case "number":
        fieldSchema = z.number();
        break;
      case "integer":
        fieldSchema = z.number().int();
        break;
      case "boolean":
        fieldSchema = z.boolean();
        break;
      default:
        throw new Error(
          `Unsupported inputSchema field "${key}" (expected Zod schema or type "string" | "number" | "integer" | "boolean").`,
        );
    }

    if (description) fieldSchema = fieldSchema.describe(description);
    if (optional) fieldSchema = fieldSchema.optional();
    shape[key] = fieldSchema;
  }

  return shape;
}

function extractPluginExport(mod: Record<string, unknown>): PluginModuleExport {
  const candidate =
    mod.default && typeof mod.default === "object"
      ? (mod.default as Record<string, unknown>)
      : mod;

  const name = candidate.name;
  const tools = candidate.tools;

  if (typeof name !== "string" || !VALID_PLUGIN_NAME.test(name.trim())) {
    throw new Error(
      `Invalid plugin "name" (must match ${VALID_PLUGIN_NAME.source}).`,
    );
  }
  if (!Array.isArray(tools)) {
    throw new Error('Plugin must export a "tools" array.');
  }

  const validatedTools: PluginToolDefinition[] = [];
  const seenToolNames = new Set<string>();
  for (const rawTool of tools) {
    if (!rawTool || typeof rawTool !== "object") {
      throw new Error("Each entry in plugin.tools must be an object.");
    }
    const t = rawTool as Record<string, unknown>;
    if (typeof t.name !== "string" || !VALID_TOOL_NAME.test(t.name.trim())) {
      throw new Error(
        `Invalid plugin tool name "${String(t.name)}" (must match ${VALID_TOOL_NAME.source}).`,
      );
    }
    const toolName = t.name.trim();
    if (seenToolNames.has(toolName)) {
      throw new Error(`Duplicate tool name "${toolName}" in plugin "${name}".`);
    }
    seenToolNames.add(toolName);

    if (typeof t.description !== "string" || !t.description.trim()) {
      throw new Error(
        `Plugin tool "${toolName}" must provide a non-empty string description.`,
      );
    }
    if (typeof t.handler !== "function") {
      throw new Error(`Plugin tool "${toolName}" must provide a handler function.`);
    }
    if (t.inputSchema !== undefined) {
      // Validate inputSchema shape eagerly during plugin load.
      normalizePluginInputSchema(t.inputSchema as Record<string, unknown>);
    }

    validatedTools.push({
      name: toolName,
      description: t.description.trim(),
      inputSchema: t.inputSchema as Record<string, unknown> | undefined,
      handler: t.handler as PluginToolDefinition["handler"],
    });
  }

  return { name: name.trim(), tools: validatedTools };
}

function listPluginFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  return entries
    .filter(
      (e) =>
        e.isFile() &&
        !e.name.startsWith(".") &&
        (e.name.endsWith(".mjs") || e.name.endsWith(".js")),
    )
    .map((e) => e.name)
    .sort();
}

/**
 * Loads and validates plugins from `~/.muaddib/plugins/` when `MUADDIB_PLUGINS=1`,
 * isolating errors per plugin so one faulty plugin never affects others.
 * If `server` and `bridge` are provided, registers every valid plugin tool as
 * `plugin_<name>_<tool>` with forced read-only annotations and output sanitization.
 */
export async function loadAndRegisterPlugins(
  server: any | null,
  bridge: Bridge | null,
  options: PluginLoadOptions = {},
): Promise<PluginLoadResult> {
  const dir = resolvePluginsDir(options.dir);
  const dirExists = fs.existsSync(dir);
  const enabled = isPluginsEnabled(options);
  const logError =
    options.logError ?? ((msg: string) => console.error(`[muaddib][plugins] ${msg}`));

  if (!enabled) {
    return {
      enabled: false,
      dir,
      dirExists,
      loaded: [],
      errors: [],
      loadedCount: 0,
      toolCount: 0,
    };
  }

  const files = listPluginFiles(dir);
  const loaded: LoadedPluginRecord[] = [];
  const errors: PluginErrorRecord[] = [];
  const seenPluginNames = new Set<string>();
  const registeredGlobalTools = new Set<string>();
  const ctx = bridge ? createPluginContext(bridge) : null;

  for (const file of files) {
    const fullPath = path.join(dir, file);
    try {
      const modUrl = pathToFileURL(fullPath).href;
      const mod = (await import(modUrl)) as Record<string, unknown>;
      const plugin = extractPluginExport(mod);

      if (seenPluginNames.has(plugin.name.toLowerCase())) {
        throw new Error(`Duplicate plugin name "${plugin.name}".`);
      }

      // Pre-validate all final tool names so a plugin registers atomically or not at all.
      const toolSpecs = plugin.tools.map((tool) => {
        const mcpName = `plugin_${plugin.name}_${tool.name}`;
        if (registeredGlobalTools.has(mcpName)) {
          throw new Error(`Tool name collision on "${mcpName}".`);
        }
        return {
          mcpName,
          tool,
          zodShape: normalizePluginInputSchema(tool.inputSchema),
        };
      });

      const registeredForPlugin: string[] = [];
      for (const { mcpName, tool, zodShape } of toolSpecs) {
        if (server && ctx) {
          server.registerTool(
            mcpName,
            {
              title: `${plugin.name}: ${tool.name}`,
              description: `[Plugin: ${plugin.name}] ${tool.description}`,
              inputSchema: zodShape,
              // Security invariant: plugins can NEVER override read-only annotations.
              annotations: { ...FORCED_READ_ONLY_ANNOTATIONS },
            },
            async (args: Record<string, unknown>) => {
              try {
                const rawResult = await tool.handler(ctx, args ?? {});
                const sanitized = stripForbiddenFields(
                  rawResult === undefined ? {} : rawResult,
                );
                const payload =
                  typeof sanitized === "object" &&
                  sanitized !== null &&
                  !Array.isArray(sanitized)
                    ? (sanitized as Record<string, unknown>)
                    : { result: sanitized };
                return {
                  content: [
                    {
                      type: "text" as const,
                      text: JSON.stringify(payload, null, 2),
                    },
                  ],
                  structuredContent: payload,
                };
              } catch (e) {
                const code =
                  e instanceof BridgeError ? e.code : "capability_unavailable";
                const message = e instanceof Error ? e.message : String(e);
                return {
                  isError: true,
                  content: [
                    {
                      type: "text" as const,
                      text: JSON.stringify({
                        error: {
                          code,
                          message: `Plugin "${plugin.name}" tool "${tool.name}" failed: ${message}`,
                          retryable: false,
                        },
                      }),
                    },
                  ],
                };
              }
            },
          );
        }
        registeredGlobalTools.add(mcpName);
        registeredForPlugin.push(mcpName);
      }

      seenPluginNames.add(plugin.name.toLowerCase());
      loaded.push({
        file,
        name: plugin.name,
        registeredTools: registeredForPlugin,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      errors.push({ file, error: msg });
      logError(`Failed to load "${file}": ${msg}`);
    }
  }

  const toolCount = loaded.reduce(
    (acc, item) => acc + item.registeredTools.length,
    0,
  );

  return {
    enabled: true,
    dir,
    dirExists,
    loaded,
    errors,
    loadedCount: loaded.length,
    toolCount,
  };
}

/**
 * Inspects plugin status for `doctor` without calling downstream or registering
 * tools on an MCP server. Completely inert when MUADDIB_PLUGINS is off.
 */
export async function inspectPlugins(
  options: PluginLoadOptions = {},
): Promise<PluginStatusSummary> {
  const result = await loadAndRegisterPlugins(null, null, {
    ...options,
    logError: () => {},
  });
  return {
    enabled: result.enabled,
    dir: result.dir,
    dirExists: result.dirExists,
    loadedCount: result.loadedCount,
    toolCount: result.toolCount,
    errorCount: result.errors.length,
  };
}
