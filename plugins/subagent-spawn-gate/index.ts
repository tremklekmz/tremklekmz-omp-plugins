import type { ExtensionAPI, ExtensionContext, ExtensionUIContext } from "@oh-my-pi/pi-coding-agent";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
import { searchSelect } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/search-select";
import { applyToItem, cappedEffort, type Decision, LEVELS, matchModels, promptOf, taskItems, withEffort } from "./policy";

// OMP pauses its 30s handler limit only for a session's own dialogs in `tool_call`. Everywhere else the gate
// must answer first: a `before_subagent_spawn` handler that times out lets the spawn through.
const DEADLINE_MS = 25_000;
const PREVIEW_CHARS = 600;
const PAGE_SIZE = 50;
const DEFAULT_LABEL = "(default)";
const NO_UI = "Spawning a subagent needs user approval, and no interactive UI is reachable.";

// Prepared factories share this module, so a subagent can ask through its interactive ancestor's UI.
const sharedUi = new Map<string, ExtensionUIContext>();

interface Review {
  ui: ExtensionUIContext;
  ctx: ExtensionContext;
  /** Names the spawn in every dialog, since dialogs of parallel spawns can interleave. */
  label: string;
  /** Absent when the host does not expose the prompt (eval `agent()`, `workpool()`). */
  prompt?: string;
  requestedModel?: string;
  requestedEffort?: string;
  /** Later spawns of the same call. */
  remaining: number;
  signal?: AbortSignal;
}

interface Outcome {
  decision: Decision;
  prompt?: string;
  approveRest?: boolean;
}

export default function subagentSpawnGate(pi: ExtensionAPI): void {
  const decisions = new Map<string, Decision>();

  const uiFor = (ctx: ExtensionContext): ExtensionUIContext | undefined =>
    ctx.hasUI ? ctx.ui : ctx.agent.parentId === undefined ? undefined : sharedUi.get(ctx.agent.parentId);

  /** Efforts the chosen model supports, and what each becomes under OMP's parent cap. */
  function effortOptions(ctx: ExtensionContext, model: string | undefined): { level: string; actual: string }[] {
    const supported: readonly string[] = (model && ctx.models.resolve(model)?.thinking?.efforts) || LEVELS.slice(1);
    const capped = lookup("task.capEffortAtParent")?.get(pi.pi.settings) !== false;
    const parent = capped ? pi.getThinkingLevel() : undefined;
    return ["off", ...supported].map(level => ({ level, actual: cappedEffort(level, parent, supported) }));
  }

  async function pickModel({ ui, ctx, label, signal }: Review): Promise<string | undefined> {
    const selectors = ctx.models.list().map(model => `${model.provider}/${model.id}`);
    return searchSelect<string>(
      ui,
      `Model for ${label}`,
      {
        noun: "models",
        placeholder: "Search models",
        debounceMs: 0,
        search: async (query, cursor) => {
          const found = [...(query ? [] : [DEFAULT_LABEL]), ...matchModels(selectors, query)];
          const start = Number(cursor ?? 0);
          const end = start + PAGE_SIZE;
          return {
            items: found.slice(start, end).map(value => ({ label: value, value })),
            next: end < found.length ? String(end) : undefined,
          };
        },
      },
      { signal },
    );
  }

  async function review(request: Review): Promise<Outcome> {
    const { ui, ctx, label, signal, remaining } = request;
    const decision: Decision = {};
    let prompt = request.prompt;
    for (;;) {
      const chosen = decision.effort;
      const actual = effortOptions(ctx, decision.model).find(option => option.level === chosen)?.actual;
      const capNote = chosen !== undefined && actual !== undefined && actual !== chosen ? ` (capped, runs at ${actual})` : "";
      const model = `Model: ${decision.model ?? request.requestedModel ?? DEFAULT_LABEL}`;
      const effort = `Effort: ${chosen ?? request.requestedEffort ?? DEFAULT_LABEL}${capNote}`;
      const approveAll = `Approve this and the remaining ${remaining}`;
      const preview = prompt && prompt.length > PREVIEW_CHARS ? `${prompt.slice(0, PREVIEW_CHARS)}…` : prompt;
      const pick = await ui.select(
        [`Spawn subagent ${label}`, preview].filter(Boolean).join("\n"),
        ["Approve", ...(remaining ? [approveAll] : []), model, effort, ...(prompt === undefined ? [] : ["Edit prompt"]), "Reject"],
        { signal },
      );
      if (pick === "Approve" || pick === approveAll) return { decision, prompt, approveRest: pick === approveAll };
      if (pick === model) {
        const next = await pickModel(request);
        if (next !== undefined) {
          decision.model = next === DEFAULT_LABEL ? undefined : next;
          decision.effort = undefined; // Levels differ between models.
        }
      } else if (pick === effort) {
        const options = effortOptions(ctx, decision.model).map(option => ({
          label: option.level,
          description: option.actual === option.level ? undefined : `capped at the parent's effort, runs at ${option.actual}`,
        }));
        const next = await ui.select(`Effort for ${label}`, [DEFAULT_LABEL, ...options], { signal });
        if (next !== undefined) decision.effort = next === DEFAULT_LABEL ? undefined : next;
        const result = effortOptions(ctx, decision.model).find(option => option.level === decision.effort);
        if (result && result.actual !== result.level) {
          ui.notify(`${label} will run at ${result.actual}, not ${result.level}: task.capEffortAtParent is on.`, "warning");
        }
      } else if (pick === "Edit prompt") {
        const next = await ui.editor(`Prompt for ${label}`, prompt, { signal });
        if (next?.trim()) prompt = next;
      } else {
        // Reject, Escape, and an expired deadline all refuse.
        const reject = signal?.aborted
          ? "The user did not answer the spawn approval in time."
          : "The user rejected this subagent spawn. Do not retry it unchanged.";
        return { decision: { reject } };
      }
    }
  }

  pi.on("session_start", (_event, ctx) => {
    const ui = uiFor(ctx);
    if (ui) sharedUi.set(ctx.agent.id, ui);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    sharedUi.delete(ctx.agent.id);
  });

  // OMP blocks the call when this handler throws or times out.
  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== "task") return;
    const ui = uiFor(ctx);
    if (!ui) return { block: true, reason: NO_UI };

    const input = structuredClone(event.input) as Record<string, unknown>;
    const items = taskItems(input);
    const signal = ctx.hasUI ? undefined : AbortSignal.timeout(DEADLINE_MS);
    const made: Decision[] = [];
    for (const [index, item] of items.entries()) {
      const position = items.length > 1 ? `${index + 1}/${items.length} ` : "";
      const name = [item.name, `(${item.agent ?? "task"})`].filter(Boolean).join(" ");
      const outcome = await review({
        ui,
        ctx,
        label: `${position}${name}${ctx.hasUI ? "" : ` from ${ctx.agent.id}, ${DEADLINE_MS / 1000}s to answer`}`,
        prompt: promptOf(item),
        requestedModel: typeof item.model === "string" && item.model ? item.model : undefined,
        requestedEffort: typeof item.effort === "string" ? item.effort : undefined,
        remaining: items.length - index - 1,
        signal,
      });
      made.push(outcome.decision);
      if (!outcome.decision.reject) applyToItem(item, outcome.prompt ?? "", outcome.decision);
      if (outcome.approveRest) break;
    }
    if (items.length === made.length && made.every(decision => decision.reject)) {
      return { block: true, reason: made[0]?.reject ?? "Nothing to spawn." };
    }
    items.forEach((_item, index) => decisions.set(`${event.toolCallId}:${index}`, made[index] ?? {}));
    return { input };
  });

  pi.on("before_subagent_spawn", async (event, ctx) => {
    // OMP lets the spawn through when this handler throws, so every failure must become a block.
    try {
      const key = `${event.parentToolCallId}:${event.itemIndex}`;
      let decision = decisions.get(key);
      decisions.delete(key);
      if (!decision) {
        const ui = uiFor(ctx);
        if (!ui) return { block: true, reason: NO_UI };
        const label = `(${event.agent}) from ${event.invocationKind}, ${DEADLINE_MS / 1000}s to answer`;
        ({ decision } = await review({ ui, ctx, label, remaining: 0, signal: AbortSignal.timeout(DEADLINE_MS) }));
      }
      if (decision.reject) return { block: true, reason: decision.reject };
      const { model, effort } = decision;
      if (!model && !effort) return;
      const current = ctx.models.current();
      const inherited = event.patterns.length || !current ? event.patterns : [`${current.provider}/${current.id}`];
      const patterns = model ? [model] : inherited;
      return { model: effort ? patterns.map(pattern => withEffort(pattern, effort)) : patterns, note: "chosen by user" };
    } catch (error) {
      return { block: true, reason: `Spawn approval failed: ${error instanceof Error ? error.message : String(error)}` };
    }
  });
}
