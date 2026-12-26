// The /kb completions wiring oracle: the argumentCompletions callback wired
// through registerCommand, driven through fakePi against a live session.

import { describe, expect, it } from "vitest";
import { PINNED_SIYUAN_VERSION } from "siyuan-kernel-primitives";
import register, { type GnubrainDeps } from "../../index.js";
import {
	createFakeCtx as fakeCtx,
	createFakePi as fakePi,
} from "../helpers/fakePi.js";

const SETTINGS = JSON.stringify({
	gnubrain: {
		baseUrl: "http://127.0.0.1:6806",
		apiToken: "token",
		kbs: [
			{ name: "projects", notebook: "nb-p" },
			{ name: "recipes", notebook: "nb-r" },
			// Configured but absent from the notebook list — dropped from
			// validKBs and never offered in the popup.
			{ name: "archive", notebook: "nb-a" },
		],
		defaultKBs: ["recipes"],
	},
});

function deps(): GnubrainDeps {
	return {
		readFile: async (path: string) => {
			if (path.startsWith("/project")) {
				throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
			}
			return SETTINGS;
		},
		createClient: () =>
			({
				baseUrl: "http://127.0.0.1:6806",
				getVersion: async () => PINNED_SIYUAN_VERSION,
				listNotebooks: async () => ({
					notebooks: [
						{
							id: "nb-p",
							name: "projects",
							encrypted: false,
							unlocked: true,
							closed: false,
						},
						{
							id: "nb-r",
							name: "recipes",
							encrypted: false,
							unlocked: true,
							closed: false,
						},
					],
				}),
			}) as never,
	};
}

const COMPLETION_CASES = [
	[
		"",
		["all ", "tools ", "status ", "projects ", "recipes ", "--help "],
		["all", "tools", "status", "projects", "recipes", "--help"],
	],
	[
		"tools ",
		["tools read ", "tools write ", "tools off ", "tools --help "],
		["read", "write", "off", "--help"],
	],
	["--", ["--help "], ["--help"]],
	["pro", ["projects "], ["projects"]],
	["all ", ["all on ", "all off ", "all --help "], ["on", "off", "--help"]],
] as const;

describe("/kb argument completions", () => {
	it("offers the spec vocabulary and live valid KB names, never dropped KBs", async () => {
		const { pi, fire, completions } = fakePi();
		register(pi, deps());
		const { ctx } = fakeCtx();
		await fire("session_start", ctx);

		for (const [input, values, labels] of COMPLETION_CASES) {
			const items = await completions(input);
			expect(
				items.map((i) => i.value),
				input,
			).toEqual(values);
			expect(
				items.map((i) => i.label),
				input,
			).toEqual(labels);
		}
		expect((await completions("")).map((i) => i.value)).not.toContain(
			"archive ",
		);
	});
});
