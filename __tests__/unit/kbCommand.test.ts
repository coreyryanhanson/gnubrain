import { describe, expect, it } from "vitest";
import { dispatchKbCommand } from "../../kbCommand.js";
import {
	NOTEBOOK_LISTING_FAILED_MESSAGE,
	RATE_LIMIT_SKIP_MESSAGE,
} from "../../kbScope.js";
import { validation } from "./fixtures.js";

type Validation = ReturnType<typeof validation>;

const status = (v: Validation = validation()) =>
	dispatchKbCommand({
		path: "status",
		tokens: [],
		validation: v,
		toolsetLines: [],
		readsEnabled: true,
		writesEnabled: false,
	});

const toggle = (
	tokens: readonly [string, string],
	v: Validation = validation(),
) =>
	dispatchKbCommand({
		path: "toggle",
		tokens,
		validation: v,
		toolsetLines: [],
		readsEnabled: true,
		writesEnabled: false,
	});

const toolsSet = (
	verb: "read" | "write" | "off",
	readsEnabled: boolean,
	writesEnabled: boolean,
) =>
	dispatchKbCommand({
		path: "tools/set",
		tokens: [verb],
		validation: validation(),
		toolsetLines: [],
		readsEnabled,
		writesEnabled,
	});

describe("dispatchKbCommand", () => {
	it("/kb status prints the scope and the available-but-off set", () => {
		const result = status();
		expect(result.message).toBe("scope: recipes\navailable but off: projects");
		expect(result.newScope).toBeUndefined();
	});

	it("/kb status on an empty scope says (none)", () => {
		const result = status(validation({ scope: [] }));
		expect(result.message).toContain("scope: (none)");
	});

	it("/kb status prints the warn-and-drop reasons — the scope silently shrank, so name what fell out", () => {
		const result = status(
			validation({
				warnings: ["KB 'stale' is not available — dropped from scope"],
			}),
		);
		expect(result.message).toContain(
			"KB 'stale' is not available — dropped from scope",
		);
	});

	it("/kb <name> on activates an inactive KB (full snapshot)", () => {
		const result = toggle(["projects", "on"]);
		expect(result.newScope).toEqual(["recipes", "projects"]);
	});

	it("/kb <name> off deactivates an active KB", () => {
		const result = toggle(["recipes", "off"]);
		expect(result.newScope).toEqual([]);
	});

	it("an idempotent re-toggle reports the no-op without rewriting the snapshot", () => {
		const on = toggle(["recipes", "on"]);
		expect(on.message).toContain("scope unchanged");
		expect(on.newScope).toBeUndefined();
		const off = toggle(["projects", "off"], validation({ scope: ["recipes"] }));
		expect(off.message).toContain("scope unchanged");
		expect(off.newScope).toBeUndefined();
	});

	it("/kb all on activates the full valid set in config order, skipping invalid KBs", () => {
		const v = validation({
			validKBs: [
				["recipes", "nb-r"],
				["projects", "nb-p"],
			],
		});
		const result = toggle(["all", "on"], v);
		expect(result.newScope).toEqual(["recipes", "projects"]);
	});

	it("/kb all off writes an empty scope", () => {
		const result = toggle(["all", "off"]);
		expect(result.newScope).toEqual([]);
	});

	it("/kb all on with zero valid KBs is a reported no-op", () => {
		const result = toggle(["all", "on"], validation({ validKBs: [] }));
		expect(result.message).toContain("no valid KBs to activate");
		expect(result.newScope).toBeUndefined();
	});

	it("toggles on a shape-degraded session name the config problem, not an unknown KB", () => {
		const v = validation({ shapeErrors: ["kbs must be an array"] });
		v.settings = undefined;
		v.validKBs = new Map();
		v.scope = [];
		for (const tokens of [
			["recipes", "on"],
			["all", "on"],
		] as const) {
			const result = toggle(tokens, v);
			expect(result.severity).toBe("error");
			expect(result.message).toContain("gnubrain settings are invalid");
			expect(result.newScope).toBeUndefined();
		}
	});

	it("toggles on a rate-limit-skipped session name the skip", () => {
		const v = validation({ validKBs: [], scope: [] });
		v.skippedDueToRateLimit = true;
		v.lsNotebooksOk = false;
		for (const tokens of [
			["recipes", "on"],
			["all", "on"],
		] as const) {
			const result = toggle(tokens, v);
			expect(result.severity).toBe("error");
			expect(result.message).toBe(RATE_LIMIT_SKIP_MESSAGE);
			expect(result.newScope).toBeUndefined();
		}
	});

	it("toggles on a listing-failed session name the listing failure, not an empty valid set", () => {
		const v = validation({ validKBs: [], scope: [] });
		v.lsNotebooksOk = false;
		for (const tokens of [
			["recipes", "on"],
			["all", "on"],
		] as const) {
			const result = toggle(tokens, v);
			expect(result.severity).toBe("error");
			expect(result.message).toBe(NOTEBOOK_LISTING_FAILED_MESSAGE);
			expect(result.newScope).toBeUndefined();
		}
	});

	it("toolset verbs still work on a degraded session", () => {
		const v = validation({ shapeErrors: ["kbs must be an array"] });
		v.settings = undefined;
		v.validKBs = new Map();
		v.scope = [];
		const result = dispatchKbCommand({
			path: "tools/set",
			tokens: ["off"],
			validation: v,
			toolsetLines: [],
			readsEnabled: true,
			writesEnabled: true,
		});
		expect(result.newReadsEnabled).toBe(false);
		expect(result.newWritesEnabled).toBe(false);
	});

	it("an unknown name is rejected as an error with no scope change", () => {
		const result = toggle(["nope", "on"]);
		expect(result.severity).toBe("error");
		expect(result.newScope).toBeUndefined();
	});

	it("a configured-but-invalid name is rejected as an error with no scope change", () => {
		const result = toggle(
			["archive", "on"],
			validation({
				kbs: [
					{ name: "recipes", notebook: "nb-r" },
					{ name: "projects", notebook: "nb-p" },
					{ name: "archive", notebook: "nb-a" },
				],
				validKBs: [
					["recipes", "nb-r"],
					["projects", "nb-p"],
				],
			}),
		);
		expect(result.severity).toBe("error");
		expect(result.newScope).toBeUndefined();
	});

	// /kb tools verbs are state setters over BOTH toolsets.
	it("/kb tools read sets the read-only state; re-issuing it is a reported no-op", () => {
		const on = toolsSet("read", true, false);
		expect(on.message).toContain("already read-only");
		expect(on.newReadsEnabled).toBeUndefined();
		expect(on.newWritesEnabled).toBeUndefined();
		// From read+write, `read` explicitly disables writes.
		const fromWrite = toolsSet("read", true, true);
		expect(fromWrite.message).toContain("read-only");
		expect(fromWrite.newReadsEnabled).toBe(true);
		expect(fromWrite.newWritesEnabled).toBe(false);
		const off = toolsSet("read", false, false);
		expect(off.message).toContain("read-only");
		expect(off.newReadsEnabled).toBe(true);
		expect(off.newWritesEnabled).toBe(false);
	});

	it("/kb tools write targets read+write; enabling cascades reads on", () => {
		const fromRead = toolsSet("write", true, false);
		expect(fromRead.message).toContain("read+write");
		expect(fromRead.newReadsEnabled).toBe(true);
		expect(fromRead.newWritesEnabled).toBe(true);
		const fromOff = toolsSet("write", false, false);
		expect(fromOff.newReadsEnabled).toBe(true);
		expect(fromOff.newWritesEnabled).toBe(true);
		const noop = toolsSet("write", true, true);
		expect(noop.message).toContain("already read+write");
		expect(noop.newReadsEnabled).toBeUndefined();
		expect(noop.newWritesEnabled).toBeUndefined();
	});

	it("/kb tools off masks both toolsets; re-issuing it is a reported no-op", () => {
		const on = toolsSet("off", true, true);
		expect(on.message).toContain("all kb toolsets masked");
		expect(on.newReadsEnabled).toBe(false);
		expect(on.newWritesEnabled).toBe(false);
		const partial = toolsSet("off", true, false);
		expect(partial.newReadsEnabled).toBe(false);
		expect(partial.newWritesEnabled).toBe(false);
		const off = toolsSet("off", false, false);
		expect(off.message).toContain("already off");
		expect(off.newReadsEnabled).toBeUndefined();
		expect(off.newWritesEnabled).toBeUndefined();
	});

	it.each([
		["status", ["extra"]],
		["toggle", ["recipes"]],
		["toggle", ["recipes", "bogus"]],
		["toggle", ["recipes", "on", "extra"]],
		["tools/set", []],
		["tools/set", ["bogus"]],
		["tools/set", ["read", "extra"]],
	] as const)("throws on malformed direct call: %s %j", (path, tokens) => {
		expect(() =>
			dispatchKbCommand({
				path,
				tokens,
				validation: validation(),
				toolsetLines: [],
				readsEnabled: true,
				writesEnabled: false,
			}),
		).toThrow();
	});
});
