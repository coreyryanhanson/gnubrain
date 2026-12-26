// The local shape oracle for the /kb spec: routed runs, refusals, separator
// lines, help routes, and the derived grammar reserved-name set.

import {
	reservedLiterals,
	route,
	usageLine,
	type Route,
} from "pi-input/command";
import { describe, expect, it } from "vitest";
import { kbSpec } from "../../kbSpec.js";

type RunRoute = Extract<Route<typeof kbSpec>, { kind: "run" }>;
type ErrRoute = Extract<Route<typeof kbSpec>, { kind: "error" }>;

function asRun(raw: string): RunRoute {
	const r = route(kbSpec, raw);
	if (r.kind !== "run") throw new Error(`expected run, got ${r.kind}: ${raw}`);
	return r;
}

function asError(raw: string): ErrRoute {
	const r = route(kbSpec, raw);
	if (r.kind !== "error") {
		throw new Error(`expected error, got ${r.kind}: ${raw}`);
	}
	return r;
}

describe("kbSpec routed runs", () => {
	it.each([
		["status", "status", []],
		["all on", "toggle", ["all", "on"]],
		["recipes off", "toggle", ["recipes", "off"]],
		["tools read", "tools/set", ["read"]],
		['"all" on', "toggle", ["all", "on"]],
		['tools "read"', "tools/set", ["read"]],
		['"my kb" on', "toggle", ["my kb", "on"]],
	])("%j routes to %s with args %j", (raw, path, args) => {
		const r = asRun(raw);
		expect(r.path).toBe(path);
		expect(r.args).toEqual(args);
	});
});

describe("kbSpec refusals", () => {
	it.each(["recipes", "all", '""'])("%j refuses as missing", (raw) => {
		const r = asError(raw);
		expect(r.reason).toBe("missing");
		expect(r.address).toBe("kb");
	});

	it("a mistyped toggle verb refuses as enum naming the word", () => {
		const r = asError("recipes bogus");
		expect(r.reason).toBe("enum");
		if (r.reason === "enum") expect(r.word).toBe("bogus");
		expect(r.address).toBe("kb");
	});

	it.each(["tools bogus", 'tools ""'])(
		"%j refuses as unknown-input at the tools level",
		(raw) => {
			const r = asError(raw);
			expect(r.reason).toBe("unknown-input");
			expect(r.address).toBe("kb tools");
		},
	);

	it("tools read extra refuses as arity", () => {
		const r = asError("tools read extra");
		expect(r.reason).toBe("arity");
		expect(r.address).toBe("kb tools");
	});

	it("all on extra refuses as arity", () => {
		const r = asError("all on extra");
		expect(r.reason).toBe("arity");
		expect(r.address).toBe("kb");
	});

	it.each(["on", "read on", "--foo on"])(
		"%j refuses a reserved word as supplier data",
		(raw) => {
			const r = asError(raw);
			expect(r.reason).toBe("reserved");
			expect(r.address).toBe("kb");
		},
	);

	it.each([
		["--bogus", "kb"],
		["tools read --bogus", "kb tools"],
	])("%j refuses as unknown-flag", (raw, address) => {
		const r = asError(raw);
		expect(r.reason).toBe("unknown-flag");
		expect(r.address).toBe(address);
		if (r.reason === "unknown-flag") expect(r.token).toBe("--bogus");
	});

	it.each([
		["--", "kb"],
		["tools read --", "kb tools"],
	])("%j refuses an unclaimed separator", (raw, address) => {
		const r = asError(raw);
		expect(r.reason).toBe("unclaimed-tail");
		expect(r.address).toBe(address);
	});
});

describe("kbSpec help routes", () => {
	it.each([
		["--help", ""],
		['"--help"', ""],
		["", ""],
		["tools", "tools"],
		["tools --help", "tools"],
		["all --help", "toggle"],
		["bogus --help", "toggle"],
		["tools read --help", "tools/set"],
	])("%j renders the %s help route", (raw, path) => {
		const r = route(kbSpec, raw);
		expect(r.kind).toBe("help");
		if (r.kind !== "help") return;
		expect(r.path).toBe(path);
		expect(r.level).toBe("info");
	});
});

describe("kbSpec derived grammar", () => {
	it("renders the toggle usage line", () => {
		expect(usageLine(kbSpec, "toggle")).toBe(
			"Usage: /kb <all | <name>> <on | off>",
		);
	});

	it("reserves the seven /kb words", () => {
		const reserved = reservedLiterals(kbSpec);
		for (const word of [
			"all",
			"on",
			"off",
			"read",
			"write",
			"tools",
			"status",
		]) {
			expect(reserved.has(word)).toBe(true);
		}
		expect(reserved.size).toBe(7);
	});
});
