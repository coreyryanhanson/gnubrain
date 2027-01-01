// KB-scope vocabulary and resolution — the pieces the gate, the tool
// registrations, the status slot, and the /kb command all consume. Kept
// apart from gate.ts's dispatch so presentation surfaces (status, /kb)
// never depend on the gate module: they import from here, the gate
// imports from here, and the dependency direction stays one-way.

import type { SessionValidation } from "./validation.js";

/** scope persistence payload — a complete snapshot of the active set. */
export const KB_SCOPE_ENTRY_TYPE = "kb-scope";

/** Latest `kb-scope` entry wins; none → undefined (caller falls back to
 * defaultKBs). A malformed entry (active not an array) fails closed as []
 * rather than resurrecting defaults. */
export function latestPersistedScope(
	entries: { type: string; customType?: string; data?: unknown }[],
): string[] | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry?.type === "custom" && entry.customType === KB_SCOPE_ENTRY_TYPE) {
			const data = entry.data as { active?: unknown } | undefined;
			if (Array.isArray(data?.active)) {
				return data.active.filter((n): n is string => typeof n === "string");
			}
			return [];
		}
	}
	return undefined;
}

/** `query`/`search` take an array of names; every other tool exactly one. */
export type KbArity = "array" | "single";

/** Empty-scope wording — shared by the gate and the `kbs` discovery
 * form (kb_read), which reuses it verbatim for an empty active set. */
export const EMPTY_SCOPE_MESSAGE =
	"no KBs in scope — activate one with /kb <name> on, or set gnubrain.defaultKBs";

/** Rate-limit-skip wording — shared by the named-KB refusal (kbNameProblem)
 * and the `kbs` discovery form, which has no name to re-validate. */
export const RATE_LIMIT_SKIP_MESSAGE =
	"session validation was skipped while the kernel was rate-limited — run /kb status to re-validate";

/** Listing-failure wording — shared by the named-KB refusal and the scope
 * toggles, which cannot resolve a valid set when the listing failed. */
export const NOTEBOOK_LISTING_FAILED_MESSAGE =
	"the notebook listing failed at session start (auth or connectivity; see the session warnings). Fix baseUrl/apiToken, then run /kb status";

/** Readiness wording, shared by all four tool registrations. */
export const NOT_READY_VALIDATION =
	"kb tools are not ready — session validation has not run";

/** One rendering of the active-name list for agent- and user-facing
 * messages; a wording change lands here once. */
export function renderScopeList(names: readonly string[]): string {
	return names.length > 0 ? names.join(", ") : "(none)";
}

/** The gate guarantees every resolved name sits in the valid set; this keeps
 * that invariant explicit rather than a non-null assertion. Throw, never an
 * error envelope: ops run inside runKbCall's catch, which renders the message. */
export function resolveBox(
	name: string,
	validation: SessionValidation,
): string {
	const box = validation.validKBs.get(name);
	if (box === undefined) {
		throw new Error(
			`internal: '${name}' passed the gate but left the valid set`,
		);
	}
	return box;
}

/** Scope-unavailable cause shared by the named-KB refusal, the `/kb` scope
 * toggles, and the `kbs` discovery form — one ordered check so no surface
 * misreports a skipped or unlisted validation as a bad KB name. `name` adds
 * the named-KB prefix on the listing-failure arm. */
export function scopeUnavailableMessage(
	validation: SessionValidation,
	name?: string,
): string | undefined {
	// A validation skipped under an armed 429 cooldown has an empty valid set
	// by design — the KB is neither stale nor encrypted, so naming the skip is
	// the only honest refusal. /kb status re-validates once the cooldown expires.
	if (validation.skippedDueToRateLimit === true) {
		return RATE_LIMIT_SKIP_MESSAGE;
	}
	// The listing itself failed (bad token, wrong baseUrl, transport drop):
	// same doctrine as the rate-limit arm — the KB is neither stale nor
	// encrypted, and "stale or encrypted" would name a state the model
	// cannot act on. Keyed on settings being loaded, not just lsNotebooksOk:
	// a degraded validation (broken settings file) also carries
	// lsNotebooksOk false, and its problem is config, not the listing.
	if (validation.settings !== undefined && validation.lsNotebooksOk === false) {
		return name === undefined
			? NOTEBOOK_LISTING_FAILED_MESSAGE
			: `KB '${name}' is unavailable — ${NOTEBOOK_LISTING_FAILED_MESSAGE}`;
	}
	return undefined;
}

/** One rejection vocabulary shared by the tool `kb` param and `/kb`
 * toggles — unknown name vs configured-but-invalid. */
export function kbNameProblem(
	name: string,
	validation: SessionValidation,
): string | undefined {
	const unavailable = scopeUnavailableMessage(validation, name);
	if (unavailable !== undefined) return unavailable;
	if (validation.validKBs.has(name)) return undefined;
	if (!validation.settings?.kbs.some((entry) => entry.name === name)) {
		return `unknown KB '${name}'. Active: ${renderScopeList(validation.scope)}`;
	}
	// Configured but dropped from the valid set (stale/encrypted).
	return `KB '${name}' is not available (stale or encrypted notebook — see the session warnings). Active: ${renderScopeList(validation.scope)}`;
}

/** `kb` param contract — messages are the model's discovery mechanism. */
export function resolveKbParam(
	kb: unknown,
	arity: KbArity,
	validation: SessionValidation,
): { ok: true; names: string[] } | { ok: false; message: string } {
	if (kb === undefined || kb === null) {
		return {
			ok: false,
			message:
				"the 'kb' parameter is required — pass a KB name (query/search accept an array of names)",
		};
	}
	if (arity === "array") {
		if (!Array.isArray(kb) || !kb.every((n) => typeof n === "string")) {
			return {
				ok: false,
				message: "'kb' must be an array of KB name strings",
			};
		}
		const names = kb as string[];
		if (names.length === 0) {
			// Refused locally, no kernel call: an empty array must name at
			// least one KB, never "search everything".
			return {
				ok: false,
				message: "'kb' must contain at least one KB name",
			};
		}
	} else if (typeof kb !== "string") {
		// Single-arity tools declare `kb: Type.String()`; pi validates tool
		// arguments before dispatch, so an array or non-string never reaches
		// here — this guard is the local backstop, not the contract.
		return {
			ok: false,
			message: "'kb' must be exactly one KB name for this call",
		};
	}
	const requested: string[] =
		arity === "array" ? (kb as string[]) : [kb as string];
	for (const name of requested) {
		const problem = kbNameProblem(name, validation);
		if (problem !== undefined) {
			return { ok: false, message: problem };
		}
		if (!validation.scope.includes(name)) {
			return {
				ok: false,
				message: `'${name}' exists but is not in the active scope — activate it with /kb <name> on, or change gnubrain.defaultKBs in settings`,
			};
		}
	}
	// Dedupe: the search fan-out issues one kernel call per name, so a
	// repeated name would run the same search twice and merge every row
	// twice; the echo must reflect what actually ran.
	return { ok: true, names: [...new Set(requested)] };
}
