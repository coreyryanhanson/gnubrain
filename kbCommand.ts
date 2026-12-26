// /kb command — scope print, single-name and set-wide toggles, and the
// /kb tools toolset dispatcher. Pure dispatch: recovery (re-validation) runs
// before this is called; persistence and the actual toolset enable/disable
// happen in index.ts around it. Routing, grammar validation and refusal wording
// belong to the pi-input spec (kbSpec.ts); this module receives the routed
// path and pre-split tokens.

import { configRefusalEnvelope } from "./envelope.js";
import type { KbCommandPath } from "./kbSpec.js";
import {
	kbNameProblem,
	NOTEBOOK_LISTING_FAILED_MESSAGE,
	RATE_LIMIT_SKIP_MESSAGE,
	renderScopeList,
} from "./kbScope.js";
import type { SessionValidation } from "./validation.js";

interface KbCommandResult {
	message: string;
	severity: "info" | "warning" | "error";
	/** Defined only on an actual scope change — the full post-toggle snapshot. */
	newScope: string[] | undefined;
	/** Defined only on an actual toolset change — the target states (the
	 * /kb tools verbs are state setters, not toggles). */
	newReadsEnabled: boolean | undefined;
	newWritesEnabled: boolean | undefined;
}

// No scope or toolset change — every read-only / no-op return shares this.
const NO_CHANGE = {
	newScope: undefined,
	newReadsEnabled: undefined,
	newWritesEnabled: undefined,
} as const;

export function dispatchKbCommand(input: {
	path: KbCommandPath;
	tokens: readonly string[];
	validation: SessionValidation;
	/** `/kb status` appends one toolset-state line per registered toolset
	 * (tool-masking record — a masked toolset is printed, never silent). */
	toolsetLines: string[];
	/** Live toolset state — the /kb tools verbs are state setters over it.
	 * Required: the registered default is both-on, and a defaulted field
	 * would let a test simulate a state production never has. */
	readsEnabled: boolean;
	writesEnabled: boolean;
}): KbCommandResult {
	const {
		path,
		tokens,
		validation,
		toolsetLines,
		readsEnabled,
		writesEnabled,
	} = input;
	switch (path) {
		case "status": {
			if (tokens.length !== 0) {
				throw new Error(`malformed /kb status tokens: [${tokens.join(", ")}]`);
			}
			return {
				...NO_CHANGE,
				message: scopeSummary(validation, toolsetLines),
				severity: "info",
			};
		}
		case "toggle": {
			const [name, verb] = tokens;
			if (
				tokens.length !== 2 ||
				name === undefined ||
				(verb !== "on" && verb !== "off")
			) {
				throw new Error(`malformed /kb toggle tokens: [${tokens.join(", ")}]`);
			}
			return dispatchToggle(name, verb, validation);
		}
		case "tools/set": {
			const [verb] = tokens;
			if (
				tokens.length !== 1 ||
				(verb !== "read" && verb !== "write" && verb !== "off")
			) {
				throw new Error(
					`malformed /kb tools/set tokens: [${tokens.join(", ")}]`,
				);
			}
			return dispatchToolsSet(verb, readsEnabled, writesEnabled);
		}
	}
}

/** A session whose validation could not produce a trustworthy valid set names
 * that cause on every scope toggle instead of misreporting an unknown KB or an
 * empty valid set. Toolset verbs are unaffected (they read no KB scope). */
function degradedScopeProblem(
	validation: SessionValidation,
): string | undefined {
	if (validation.shapeErrors.length > 0) {
		return configRefusalEnvelope(validation.shapeErrors).message;
	}
	if (validation.skippedDueToRateLimit === true) {
		return RATE_LIMIT_SKIP_MESSAGE;
	}
	if (validation.settings !== undefined && validation.lsNotebooksOk === false) {
		return NOTEBOOK_LISTING_FAILED_MESSAGE;
	}
	return undefined;
}

function dispatchToggle(
	name: string,
	verb: "on" | "off",
	validation: SessionValidation,
): KbCommandResult {
	const degraded = degradedScopeProblem(validation);
	if (degraded !== undefined) {
		return { ...NO_CHANGE, message: degraded, severity: "error" };
	}
	const turningOn = verb === "on";
	if (name === "all") {
		const fullSet = (validation.settings?.kbs ?? []).flatMap((kb) =>
			validation.validKBs.has(kb.name) ? [kb.name] : [],
		);
		if (turningOn && fullSet.length === 0) {
			return {
				...NO_CHANGE,
				message: "no valid KBs to activate — nothing changed",
				severity: "warning",
			};
		}
		return applyScope(turningOn ? fullSet : [], validation);
	}

	const problem = kbNameProblem(name, validation);
	if (problem !== undefined) {
		return { ...NO_CHANGE, message: problem, severity: "error" };
	}
	let target: string[];
	if (!turningOn) {
		target = validation.scope.filter((n) => n !== name);
	} else if (validation.scope.includes(name)) {
		target = validation.scope;
	} else {
		target = [...validation.scope, name];
	}
	return applyScope(target, validation);
}

// /kb tools — state-setter verbs: each verb targets an absolute end
// state, so re-issuing one is a reported no-op and there is exactly one
// command per state. `write` targets read+write (the requires-cascade
// pulls reads on with it); `read` targets read-only (an explicit write
// disable); `off` masks both.
const TOOLSET_TARGETS = {
	read: {
		reads: true,
		writes: false,
		same: "kb tools already read-only",
		changed:
			"kb tools read-only — write toolset masked (/kb tools write re-enables)",
	},
	write: {
		reads: true,
		writes: true,
		same: "kb tools already read+write",
		changed: "kb tools read+write — write toolset on (reads cascaded on)",
	},
	off: {
		reads: false,
		writes: false,
		same: "kb tools already off",
		changed:
			"kb tools off — all kb toolsets masked (/kb tools read|write re-enables)",
	},
} as const;

function dispatchToolsSet(
	verb: "read" | "write" | "off",
	readsEnabled: boolean,
	writesEnabled: boolean,
): KbCommandResult {
	const target = TOOLSET_TARGETS[verb];
	if (readsEnabled === target.reads && writesEnabled === target.writes) {
		return { ...NO_CHANGE, message: target.same, severity: "info" };
	}
	return {
		message: target.changed,
		severity: "info",
		newScope: undefined,
		newReadsEnabled: target.reads,
		newWritesEnabled: target.writes,
	};
}

function applyScope(
	target: string[],
	validation: SessionValidation,
): KbCommandResult {
	// Idempotent re-toggle: report the no-op, don't rewrite an identical snapshot.
	if (sameSet(target, validation.scope)) {
		return {
			...NO_CHANGE,
			message: `scope unchanged: ${renderScopeList(validation.scope)}`,
			severity: "info",
		};
	}
	return {
		message: `scope: ${renderScopeList(target)}`,
		severity: "info",
		newScope: target,
		newReadsEnabled: undefined,
		newWritesEnabled: undefined,
	};
}

function scopeSummary(
	validation: SessionValidation,
	toolsetLines: string[],
): string {
	const lines = [`scope: ${renderScopeList(validation.scope)}`];
	// Degradation reasons (shape errors, incl. a revalidate that degraded):
	// /kb status is the diagnostic surface — never print the degraded scope
	// without naming why.
	lines.push(...validation.shapeErrors);
	// Warn-and-drop reasons (unknown config name, stale/encrypted notebook):
	// the scope silently shrank, so name what fell out.
	lines.push(...validation.warnings);
	const available = (validation.settings?.kbs ?? [])
		.map((kb) => kb.name)
		.filter((n) => validation.validKBs.has(n) && !validation.scope.includes(n));
	if (available.length > 0) {
		lines.push(`available but off: ${available.join(", ")}`);
	}
	lines.push(...toolsetLines);
	return lines.join("\n");
}

function sameSet(a: string[], b: string[]): boolean {
	return a.length === b.length && a.every((n, i) => n === b[i]);
}
