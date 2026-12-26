// The /kb command spec: the single source of routing, help, usage, refusal
// wording and completions. Route paths are derived from the rule ids here.

import {
	defineCommand,
	defineGroup,
	fixed,
	free,
	type CommandPaths,
} from "pi-input/command";

const tools = defineGroup({
	rules: [
		{
			id: "set",
			match: {
				kind: "choice",
				options: [fixed("read"), fixed("write"), fixed("off")],
			},
			summary: "Set the kb tools to read-only, read/write, or off",
		},
	],
});

export const kbSpec = defineCommand({
	name: "kb",
	rules: [
		{
			id: "toggle",
			match: {
				kind: "choice",
				options: [fixed("all"), free("name")],
			},
			slots: [
				{
					kind: "choice",
					options: [fixed("on"), fixed("off")],
				},
			],
			summary: "Enable or disable a KB, or all valid KBs",
		},
		{
			id: "tools",
			match: { kind: "words", word: "tools" },
			sub: tools,
			summary: "Change which kb tools are enabled",
		},
		{
			id: "status",
			match: { kind: "words", word: "status" },
			summary: "Print the active KB scope and kb tool state",
		},
	],
});

export type KbCommandPath = CommandPaths<typeof kbSpec>;
