import { describe, expect, it } from "bun:test";
import { applyToItem, cappedEffort, LEVELS, matchModels, promptOf, taskItems, withEffort } from "./policy";

describe("cappedEffort", () => {
	const all = LEVELS.slice(1);

	it("never raises a level, and never exceeds the parent when the model supports it", () => {
		for (const parent of LEVELS) {
			for (const requested of LEVELS) {
				const actual = LEVELS.indexOf(cappedEffort(requested, parent, all));
				expect(actual).toBe(Math.min(LEVELS.indexOf(requested), LEVELS.indexOf(parent)));
			}
		}
	});

	it.each([
		["high", undefined, ["low", "high"], "high"],
		["high", "inherit", ["low", "high"], "high"],
		["high", "medium", ["low", "high"], "low"],
		["max", "low", ["high", "max"], "high"],
		["off", "high", ["low", "high"], "off"],
		["high", "off", ["low", "high"], "off"],
		["high", "low", [], "low"],
	] as const)("requested %s under parent %s with %j runs at %s", (requested, parent, supported, expected) => {
		expect(cappedEffort(requested, parent, supported)).toBe(expected);
	});
});

describe("withEffort", () => {
	it.each([
		["openai/gpt", "openai/gpt:high"],
		["openai/gpt:low", "openai/gpt:high"],
		["openai/gpt:auto", "openai/gpt:high"],
		["openrouter/vendor/model:free", "openrouter/vendor/model:free:high"],
	])("sets %s to %s", (selector, expected) => {
		expect(withEffort(selector, "high")).toBe(expected);
	});
});

describe("task items", () => {
	it("reads batch and flat calls", () => {
		expect(taskItems({ tasks: [{ task: "a" }, { task: "b" }] }).map(promptOf)).toEqual(["a", "b"]);
		expect(taskItems({ task: "a" }).map(promptOf)).toEqual(["a"]);
	});

	it("keeps caller hints when nothing was overridden", () => {
		const item = { task: "a", model: "p/m", effort: "hi" };
		applyToItem(item, "a", {});
		expect(item).toEqual({ task: "a", model: "p/m", effort: "hi" });
	});

	it("drops hints that would beat the user's choice", () => {
		const effortOnly = { task: "a", model: "p/m", effort: "hi" };
		applyToItem(effortOnly, "b", { effort: "low" });
		expect(effortOnly as object).toEqual({ task: "b", model: "p/m" });
		const model = { task: "a", model: "p/m", effort: "hi" };
		applyToItem(model, "a", { model: "p/n" });
		expect(model as object).toEqual({ task: "a" });
	});

	it("round-trips edited steps and leaves untouched ones exact", () => {
		const item = { steps: ["one", "two"] };
		applyToItem(item, promptOf(item).replace("two", "2"), {});
		expect(item.steps).toEqual(["one", "2"]);
		const untouched = { steps: ["one\n---\nstill one", "two"] };
		applyToItem(untouched, promptOf(untouched), {});
		expect(untouched.steps).toEqual(["one\n---\nstill one", "two"]);
	});
});

describe("matchModels", () => {
	const models = ["anthropic/claude-opus", "openai/gpt-mini", "openrouter/anthropic/claude-haiku"];
	it("matches all words in any order", () => {
		expect(matchModels(models, "claude ANTHROPIC")).toEqual([models[0]!, models[2]!]);
		expect(matchModels(models, "")).toEqual(models);
		expect(matchModels(models, "claude gpt")).toEqual([]);
	});
});
