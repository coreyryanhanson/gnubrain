// The ordered kernel-free ladder of the kb_write entry, then the probe
// gate and the mode dispatch. Standalone from the tool registration
// (write.ts) so the ordering pins — file read before the probe gate,
// drift refusal before the grant, grant before the probe gate, title
// preflight before the grant — are a unit under test, not an inline closure.

import { stat as fsStat, readFile as fsReadFile } from "node:fs/promises";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { errorEnvelope, refusedEnvelope, type Envelope } from "./envelope.js";
import {
	gateWriteAttempt,
	staticDriftRefusal,
	type ProbeHandle,
	type SessionHooks,
	type SessionKernelClient,
} from "./gate.js";
import { resolveBox } from "./kbScope.js";
import type { SessionValidation } from "./validation.js";
import { grantGate, type WriteGrantState } from "./writeConfirm.js";
import { runCreateFlow } from "./writeCreate.js";
import { runEditMode } from "./writeEdit.js";
import { runAppendMode } from "./writeAppend.js";
import { runReplaceSectionMode } from "./writeReplaceSection.js";
import { runDeleteMode } from "./writeDelete.js";
import { runDeleteSectionMode } from "./writeDeleteSection.js";
import { runMoveMode } from "./writeMove.js";
import { resolveDocTarget, type WriteFlowBase } from "./writeTarget.js";
import {
	CONTENT_BEARING_MODES,
	modeVerdict,
	type WriteParams,
} from "./writeSchema.js";
import { validateTitlePreflight } from "./writeGuard.js";
import type { WriteKernelClient } from "siyuan-kernel-primitives/write";

/** Session hooks the write tool adds to the shared SessionHooks seam:
 * the per-KB write-grant state and the injectable body-file read. */
export interface WriteToolHooks extends SessionHooks<SessionKernelClient> {
	/** Session-scoped per-KB write-grant state — same lifecycle class as the
	 * breaker. */
	grantState: WriteGrantState;
	/** Injectable file-read seam (unit tests); defaults to the real
	 * readBodyFile. */
	readBodyFile?: (path: string) => Promise<string>;
}

/** Ordered kernel-free steps of the kb_write entry (mode-target shape →
 * body resolve → KB resolution → title preflight → static drift
 * refusal → grant dialog), then the probe gate → flow dispatch. */
export async function prepareWrite(
	p: WriteParams,
	hooks: WriteToolHooks,
	kernel: WriteKernelClient,
	validation: SessionValidation,
	names: string[],
	ctx: ExtensionContext,
	signal: AbortSignal | undefined,
	/** The raw (untracked) client the gate hands the op alongside the
	 * tracked one — the probe handle. Declared as `ProbeHandle` (origin +
	 * version only), so an authenticated call through it fails
	 * typecheck. */
	probeClient: ProbeHandle,
): Promise<Envelope> {
	// Uniform mode-target shape check before anything else — zero kernel
	// calls, and it covers create too (create's flow never reaches
	// runWriteMode, so this is the only check point).
	const verdict = modeVerdict(p);
	if (!verdict.ok) {
		return refusedEnvelope(verdict.message);
	}
	const mode = verdict.mode;
	// Content-body shape: markdown XOR markdownFile. Resolved
	// before the probe gate and before any guard query — the
	// file read is the call's first content step, so a bad
	// path refuses with zero kernel calls.
	let body: string | undefined = p.markdown;
	const fromFile = p.markdownFile !== undefined;
	if (CONTENT_BEARING_MODES.has(mode)) {
		if ((body !== undefined) === fromFile) {
			return refusedEnvelope(
				"provide exactly one of 'markdown' (inline string) or 'markdownFile' (path)",
			);
		}
		if (p.markdownFile !== undefined) {
			const read = hooks.readBodyFile ?? readBodyFile;
			try {
				body = await read(p.markdownFile);
			} catch (err) {
				return errorEnvelope(err instanceof Error ? err.message : String(err));
			}
		}
	}
	// KB resolution: local map lookup, zero kernel calls.
	const name = names[0] as string;
	const boxId = resolveBox(name, validation);
	// Create's title preflight: kernel-free, part of the same shape leg
	// that must precede the grant dialog.
	let title = "";
	if (verdict.mode === "create") {
		const preflight = validateTitlePreflight(verdict.params.topic);
		if (!preflight.ok) return refusedEnvelope(preflight.message);
		title = preflight.title;
	}
	// Static drift refusal before the grant dialog: kernel-free and cached
	// (probe === "drift" decides from session state alone), so a drifted
	// session refuses writes with zero kernel calls and zero dialogs. The
	// probe's live legs (unreachable retry, auth/429 classification) stay
	// below the dialog — a cached verdict may precede the prompt, a live
	// one may not.
	const drift = staticDriftRefusal(validation);
	if (drift !== null) return drift;
	// Per-KB per-interaction grant dialog (or its local refusals:
	// allowUnattendedWrites skip, held grants, terminal denial, headless
	// default-deny) — kernel-free, before the probe gate. The run's abort
	// signal rides to select: pi force-resolves the dialog to undefined on
	// abort, which lands in the single terminal denial.
	const grant = await grantGate({
		name,
		hasUI: ctx.hasUI,
		allowUnattendedWrites: validation.settings?.allowUnattendedWrites,
		writeConfirmTimeout: validation.settings?.writeConfirmTimeout,
		signal,
		select: (t, options, opts) => ctx.ui.select(t, options, opts),
		state: hooks.grantState,
	});
	if (grant !== null) return grant;
	// Write-path probe gate: a successful probe (or a per-attempt retry)
	// must precede any write. The probe is unauthenticated, so it marks no
	// kernel contact — the breaker's reset-on-success contract counts only
	// authenticated calls, and the probe runs on the raw client, which the
	// tracked proxy never wraps (the trap never sees it). The returned
	// verdict is the stamp the flow input carries: the cached-ok verdict on
	// the cached path, the fresh re-probe result on the retry path.
	const probeGate = await gateWriteAttempt({
		validation,
		kernel: probeClient,
		breaker: hooks.breaker,
	});
	if (!probeGate.ok) return probeGate.envelope;
	const flowBase: WriteFlowBase = {
		sessionId: ctx.sessionManager.getSessionId(),
		kernel,
		name,
		boxId,
		body: body ?? "",
		baselines: hooks.baselines,
		probe: probeGate.probe,
	};
	if (verdict.mode === "create") {
		return runCreateFlow({
			...flowBase,
			title,
			parentId: p.parentId,
			bodyFromFile: fromFile,
			confirmNew: p.confirmNew === true,
		});
	}
	// Non-create modes: dispatch. The mode-specific target shape (schema
	// table) was already validated by modeVerdict at the entry — the ok
	// arm's narrowed params are the dispatch's payload — and the per-KB
	// grant already resolved before the probe gate — a denied write costs
	// zero kernel round-trips.
	const target = await resolveDocTarget(
		kernel,
		boxId,
		name,
		verdict.params.docId,
	);
	if ("status" in target) return target;
	switch (verdict.mode) {
		case "edit":
			return runEditMode({ ...flowBase, params: verdict.params }, target);
		case "append":
			return runAppendMode({ ...flowBase, params: verdict.params }, target);
		case "replace-section":
			return runReplaceSectionMode(
				{ ...flowBase, params: verdict.params },
				target,
			);
		case "delete":
			return runDeleteMode({ ...flowBase, params: verdict.params }, target);
		case "delete-section":
			return runDeleteSectionMode(
				{ ...flowBase, params: verdict.params },
				target,
			);
		case "move":
			return runMoveMode({ ...flowBase, params: verdict.params }, target);
	}
	// Exhaustive tail: the mode verdict's ok arm guarantees mode is a
	// dispatched mode — a new table key fails typecheck here until its
	// flow case exists.
	verdict satisfies never;
}

// Body input — markdown XOR markdownFile, read once at call start (the
// XOR is enforced above; this is the markdownFile half).

/** The trust posture: "must exist, must be a regular file" — no path
 * allowlisting (single-user VM holding an admin token). */
async function readBodyFile(path: string): Promise<string> {
	let stat;
	try {
		stat = await fsStat(path);
	} catch (err) {
		throw new Error(
			`markdownFile '${path}' is not readable: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	if (!stat.isFile()) {
		throw new Error(`markdownFile '${path}' is not a regular file`);
	}
	try {
		return await fsReadFile(path, "utf8");
	} catch (err) {
		throw new Error(
			`markdownFile '${path}' is unreadable: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
}
