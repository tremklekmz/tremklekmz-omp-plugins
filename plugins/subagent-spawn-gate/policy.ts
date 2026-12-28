import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog";

/** Every concrete level, weakest first. */
export const LEVELS: readonly string[] = ["off", ...THINKING_EFFORTS];

const STEP_SEPARATOR = "\n---\n";

/** What the user chose for one spawn; an absent field keeps what OMP would use. */
export interface Decision {
	model?: string;
	effort?: string;
	/** Refusal reason; the spawn must not run. */
	reject?: string;
}

/** One unit of work in a `task` call; the host owns the other fields. */
export type TaskItem = Record<string, unknown>;

/** The spawns of a `task` call, in the order OMP numbers them: `tasks[]`, or the flat call itself. */
export function taskItems(input: TaskItem): TaskItem[] {
	return Array.isArray(input.tasks) ? (input.tasks as TaskItem[]) : [input];
}

export function promptOf(item: TaskItem): string {
	return Array.isArray(item.steps) ? item.steps.join(STEP_SEPARATOR) : String(item.task ?? "");
}

/** Write an approved prompt and choice into `item`, dropping caller hints that would beat or conflict with them. */
export function applyToItem(item: TaskItem, prompt: string, decision: Decision): void {
	if (prompt !== promptOf(item)) {
		if (Array.isArray(item.steps)) item.steps = prompt.split(STEP_SEPARATOR).filter(step => step.trim());
		else item.task = prompt;
	}
	if (decision.model || decision.effort) delete item.effort;
	if (decision.model) delete item.model;
}

/** Replace a selector's `:level` suffix, leaving ids such as `vendor/model:free` alone. */
export function withEffort(selector: string, effort: string): string {
	const colon = selector.lastIndexOf(":");
	const suffix = selector.slice(colon + 1);
	const hasLevel = colon >= 0 && (suffix === "auto" || LEVELS.includes(suffix));
	return `${hasLevel ? selector.slice(0, colon) : selector}:${effort}`;
}

/**
 * The level a child runs at when OMP caps it at its parent's (`task.capEffortAtParent`). A parent at `off`
 * turns thinking off; a model whose lowest effort is above the parent's runs at that lowest effort.
 */
export function cappedEffort(requested: string, parent: string | undefined, supported: readonly string[]): string {
	const rank = (level: string): number => LEVELS.indexOf(level);
	if (parent === "off") return "off";
	if (requested === "off" || parent === undefined || rank(parent) < 0) return requested;
	const efforts = supported.filter(level => rank(level) > 0);
	const cap = Math.max(rank(parent), efforts.length ? Math.min(...efforts.map(rank)) : 0);
	if (rank(requested) <= cap) return requested;
	return efforts.filter(level => rank(level) <= cap).sort((a, b) => rank(b) - rank(a))[0] ?? parent;
}

/** Selectors containing every word of `query`, in any order and case. */
export function matchModels(selectors: readonly string[], query: string): string[] {
	const words = query.toLowerCase().split(/\s+/).filter(Boolean);
	return selectors.filter(selector => words.every(word => selector.toLowerCase().includes(word)));
}
