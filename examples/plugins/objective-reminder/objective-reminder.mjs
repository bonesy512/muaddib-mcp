/**
 * Muad'Dib Example Plugin: objective-reminder
 *
 * Conformance-safe read-only plugin using ONLY allowlisted `list_objectives`
 * through `ctx.callDownstream`. Strips all HUD markers and forbidden keys.
 * Registers as `plugin_objective_reminder_next` when MUADDIB_PLUGINS=1.
 */

export default {
  name: "objective_reminder",
  tools: [
    {
      name: "next",
      description:
        "Return a concise checklist of active incomplete objectives and the next incomplete task for each (omits HUD markers and coordinates).",
      inputSchema: {
        max_items: {
          type: "integer",
          optional: true,
          description: "Maximum number of active reminders to return (default: 5).",
        },
      },
      async handler(ctx, args) {
        const maxItems =
          typeof args?.max_items === "number" &&
          Number.isInteger(args.max_items) &&
          args.max_items > 0
            ? Math.min(args.max_items, 20)
            : 5;

        const raw = await ctx.callDownstream("list_objectives");
        const list = Array.isArray(raw?.objectives) ? raw.objectives : [];

        const reminders = [];
        for (const obj of list) {
          if (!obj || typeof obj !== "object" || obj.completed === true) {
            continue;
          }
          const tasks = Array.isArray(obj.tasks) ? obj.tasks : [];
          const doneCount = tasks.filter((t) => t?.completed === true).length;
          const nextTask = tasks.find((t) => t?.completed !== true);
          if (!nextTask) continue;

          reminders.push({
            objective: String(obj.title ?? "Untitled objective"),
            next_step: String(nextTask.title ?? "Continue objective"),
            steps_done: doneCount,
            steps_total: tasks.length,
          });
          if (reminders.length >= maxItems) break;
        }

        return ctx.stripForbiddenFields({
          active_reminders: reminders.length,
          reminders,
          summary:
            reminders.length > 0
              ? `Next up: "${reminders[0].next_step}" (${reminders[0].objective}, ${reminders[0].steps_done}/${reminders[0].steps_total}).`
              : "No incomplete objective steps found.",
        });
      },
    },
  ],
};
