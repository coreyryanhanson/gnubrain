// The `kb_write` create flow: title guard (exact leg, then near-match
// scan — stops worded in writeCreateGuard.ts) → ID-addressed verified
// create (client-minted id, plain title, kernel-resolved parent) → echo.

import { findTitleMatches } from "siyuan-kernel-primitives";
import {
	createDocVerified,
	type CreateDocOutcome,
} from "siyuan-kernel-primitives/write";
import { errorEnvelope, unreachable, type Envelope } from "./envelope.js";
import { serveOutline } from "./outline.js";
import type { WriteFlowBase } from "./writeTarget.js";
import { finishWrite } from "./writeResult.js";
import { titlePolicyMessage } from "./writeGuard.js";
import { mutationFailureEnvelope } from "./writeLadder.js";
import { duplicateStop, nearMatchStop } from "./writeCreateGuard.js";

interface CreateFlowInput extends WriteFlowBase {
	/** Trimmed title — the kb_write entry validated it. */
	title: string;
	parentId?: string | undefined;
	/** True when the body came from markdownFile — staging is skipped. */
	bodyFromFile: boolean;
	confirmNew: boolean;
}

/** Kernel message with a non-empty fallback so an empty msg never renders
 * a dangling placeholder or clause. */
function kernelDetail(message: string): string {
	return message.trim() === "" ? "the kernel reported no detail" : message;
}

/** Refusal wording and retry posture for each structured `create-refused`
 * reason. `indexUnavailable` stays retryable (the kernel gated before any
 * source write; the caller retries once the notebook's index is ready);
 * `writeFailed` keeps the kernel message and states nothing was written. */
function createRefusedMessage(
	outcome: Extract<CreateDocOutcome, { kind: "create-refused" }>,
): string {
	switch (outcome.reason) {
		case "parentUnavailable":
			return "create refused (parentUnavailable): the parent is missing, deleted, foreign, or not a document — re-address with a live parentId and retry";
		case "planChanged":
			return "create refused (planChanged): the parent or sort plan changed concurrently — nothing was written; retry the create";
		case "documentIDConflict":
			return "create refused (documentIDConflict): the minted document ID collided with an existing block — nothing was written; retry to mint a fresh ID";
		case "indexUnavailable":
			return "create refused (indexUnavailable): the notebook's metadata is not ready — nothing was written; retry once the notebook's index is ready";
		case "invalidTitle":
		case "unsupportedTitleFormat":
			return `create refused (${outcome.reason}): the kernel rejected the title — ${kernelDetail(outcome.message)} — rephrase the title`;
		case "writeFailed":
			return `create refused (writeFailed): ${kernelDetail(outcome.message)} — nothing was written`;
	}
	outcome.reason satisfies never;
	return `create refused: ${kernelDetail(outcome.message)}`;
}

function completedList(completed: string[]): string {
	return completed.length === 0 ? "none" : completed.join(", ");
}

/** Shared display labels plus raw evidence payload for the post-commit arms;
 * labels stay separate so missing/malformed values render as text while the
 * structured fields keep their raw null/[] evidence. */
function postCommitEvidence(
	outcome: Extract<
		CreateDocOutcome,
		{ kind: "create-committed" | "create-unknown" }
	>,
) {
	return {
		reasonLabel: outcome.reason ?? "an unrecognized reason",
		stageLabel: outcome.stage ?? "an unreported stage",
		completedLabel: completedList(outcome.completed),
		evidence: {
			reason: outcome.reason,
			stage: outcome.stage,
			completed: outcome.completed,
		},
	};
}

/** Post-commit evidence frame for document/shape discrepancies — never a
 * blind recreate. */
function documentMismatchEnvelope(
	outcome: Extract<CreateDocOutcome, { kind: "document-mismatch" }>,
	ctx: { name: string },
): Envelope {
	const base = { kb: ctx.name, field: outcome.field, docId: outcome.docId };
	if (outcome.field === "document.id") {
		if (outcome.actualId === null) {
			return errorEnvelope(
				`create returned a document whose document.id is missing (minted ID '${outcome.docId}') — the document may exist under the minted ID; do NOT re-create; recover by docId '${outcome.docId}'`,
				{ ...base, actualId: outcome.actualId },
			);
		}
		return errorEnvelope(
			`create returned a document whose document.id '${outcome.actualId}' does not match the minted ID '${outcome.docId}' — the document may exist under either ID; do NOT re-create; check both ids ('${outcome.docId}' and '${outcome.actualId}') before re-creating`,
			{ ...base, actualId: outcome.actualId },
		);
	}
	if (outcome.field === "data.id") {
		const recover = `the document may exist under the minted ID; do NOT re-create; recover by docId '${outcome.docId}'`;
		return errorEnvelope(
			outcome.actualId === null
				? `create returned a document whose data.id is missing while document.id matched the minted ID '${outcome.docId}' — ${recover}`
				: `create returned a document whose data.id '${outcome.actualId}' does not match the minted ID '${outcome.docId}' while document.id matched — ${recover}`,
			{ ...base, actualId: outcome.actualId },
		);
	}
	return errorEnvelope(
		`create returned a malformed response: '${outcome.field}' is missing or not a string — docId '${outcome.docId}'; the document may exist — do NOT re-create; recover by docId '${outcome.docId}'`,
		base,
	);
}

/** The create mode's verdict frame: every guarded-create outcome other
 * than `created` → envelope. Pre-judgment arms use the shared ladder with
 * an empty tail (create has no doc target). */
async function createVerdictEnvelope(
	outcome: Exclude<CreateDocOutcome, { kind: "created" }>,
	ctx: { name: string },
): Promise<Envelope> {
	const noEchoTail = async () => ({});
	switch (outcome.kind) {
		case "create-refused":
			return errorEnvelope(createRefusedMessage(outcome), {
				kb: ctx.name,
				reason: outcome.reason,
				stage: outcome.stage,
			});
		case "create-committed": {
			const ev = postCommitEvidence(outcome);
			return errorEnvelope(
				`create committed under docId '${outcome.docId}' but reported ${ev.reasonLabel} at stage '${ev.stageLabel}' (completed: ${ev.completedLabel}) — the document exists; do NOT re-create it, recover by docId (${kernelDetail(outcome.message)})`,
				{
					kb: ctx.name,
					docId: outcome.docId,
					...ev.evidence,
				},
			);
		}
		case "create-unknown": {
			const ev = postCommitEvidence(outcome);
			return errorEnvelope(
				`create outcome unknown (${ev.reasonLabel}) at stage '${ev.stageLabel}' (completed: ${ev.completedLabel}) — the request may have written a document under mintedId '${outcome.mintedId}'; do NOT retry blindly — check by ID before re-creating (${kernelDetail(outcome.message)})`,
				{
					kb: ctx.name,
					mintedId: outcome.mintedId,
					...ev.evidence,
					verificationFailed: true,
				},
			);
		}
		case "document-mismatch":
			return documentMismatchEnvelope(outcome, ctx);
		case "index-unconfirmed":
			return errorEnvelope(
				`created '${outcome.content}' in KB '${ctx.name}' — docId ${outcome.docId}, hpath ${outcome.hpath}; the document exists but its SQL-index visibility is unconfirmed — use docId (the blocks row may lag)`,
				{
					kb: ctx.name,
					docId: outcome.docId,
					title: outcome.content,
					hpath: outcome.hpath,
				},
			);
		case "transport-unverified":
			return mutationFailureEnvelope(outcome, {
				kb: ctx.name,
				extra: { mintedId: outcome.mintedId },
				transportRecovery: `check mintedId '${outcome.mintedId}' with kb_read or kb_query before re-creating; the document may exist under it`,
				tail: noEchoTail,
			});
		case "kernel-refused":
		case "drift":
			return mutationFailureEnvelope(outcome, {
				kb: ctx.name,
				tail: noEchoTail,
			});
		case "verification-failed":
			return mutationFailureEnvelope(outcome, {
				kb: ctx.name,
				extra: { docId: outcome.docId },
				tail: noEchoTail,
			});
		case "mint-title":
			// The primitives run the trimmed-empty judgment internally; the
			// tool-surface preflight (validateTitlePreflight) normally refuses
			// first, so this arm is defense-in-depth behind it — same wording.
			return errorEnvelope(titlePolicyMessage({ kind: "empty" }));
	}
	return unreachable(outcome, "unhandled create verdict");
}

/** The create flow: title guard → guarded create → post-mint echo;
 * `confirmNew` bypasses both guard legs. */
export async function runCreateFlow(input: CreateFlowInput): Promise<Envelope> {
	const { kernel, sessionId, name, boxId } = input;
	const title = input.title;

	// Guard — exact leg first; only an empty exact leg runs the scan.
	if (!input.confirmNew) {
		const matches = await findTitleMatches(kernel, boxId, title);
		switch (matches.kind) {
			case "duplicate":
				return duplicateStop(input, title, matches.rows);
			case "near":
				return nearMatchStop(input, title, matches.rows, matches.truncated);
			case "clear":
				break;
			default:
				// Exhaustive: a new guard kind added upstream must fail
				// typecheck here — an implicit fallthrough would read it as
				// "clear" and create past the guard. Fail closed if ever hit.
				matches.kind satisfies never;
				throw new Error("internal: unhandled title-guard kind");
		}
	}

	// The version-coupled create core (preflight, mint, create, failure
	// classifier) lives in the primitive; its probe carries the gate verdict.
	const outcome = await createDocVerified(kernel, input.probe, {
		boxId,
		title,
		body: input.body,
		...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
	});
	if (outcome.kind !== "created") {
		return createVerdictEnvelope(outcome, { name });
	}

	// Post-mint echo (see finishWrite's contract — the mint may already be
	// applied).
	return finishWrite(input.name, { docId: outcome.docId }, async () => {
		const outline = await serveOutline(
			kernel,
			sessionId,
			"kb_write",
			outcome.docId,
			input.baselines,
		);
		return {
			status: "ok",
			message: `created '${outcome.content}' in KB '${name}' — docId ${outcome.docId}, hpath ${outcome.hpath}`,
			kb: name,
			docId: outcome.docId,
			title: outcome.content,
			hpath: outcome.hpath,
			...outline,
		};
	});
}
