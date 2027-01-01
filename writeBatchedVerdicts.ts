// The batched route's shared verdict doctrine — the wording fragments
// every flow riding the batched kernel route (delete-section,
// replace-section's delete leg, the section move) composes from: the
// refusal note, the recovery lead that carries the damaged-index cause, the
// cause-free clause, the two shared truncation tails, the survivor /
// nothing-deleted envelopes (sentence, absence split, payload key and
// shape), and the post-walk-truncated receipt. Keyed on the route, not on
// a verdict union — writeVerdicts is the per-verdict-arm sentence layer.
// Purely synchronous, like writeVerdicts; the async failure ladder and its
// flow-side bindings stay in writeLadder.

import { partitionByAbsence, type WalkedTree } from "siyuan-kernel-primitives";
import {
	errorEnvelope,
	partialApplyMarker,
	type Envelope,
} from "./envelope.js";
import type { VerdictKey } from "./writeVerdicts.js";

/** The batched route's shared refusal note — the kernel-refused residual
 * both batched flows (delete-section, the section move) append: the kernel
 * can fail after the batch has committed (the post-commit echo re-marshal),
 * so on the batched route this refusal is refused-by-HTTP, not proof of
 * non-application. */
export const BATCHED_ROUTE_REFUSAL_NOTE =
	"on the batched route this refusal is not proof of non-application — the batch may have committed before the failure; the outline below is the current tree";

/** The conditional damaged-index caveat shared by the same-doc batched
 * flows and both section-move recovery arms: a failed restore or dirty
 * index-repair state makes by-id deletes silently no-op behind success,
 * and a committed write to the target re-upserts the tree's index rows;
 * a clean rollback restores sources + blocktree synchronously and needs
 * no repair. */
export function repairFirstCaveat(
	target: string,
	reupsertEffect: string,
): string {
	return `if the restore failed or index repair is marked dirty, make any committed write to ${target} first (${reupsertEffect}); a clean rollback needs no repair`;
}

/** The same-doc repair-first recovery lead that delete-section's two
 * recovery clauses and replace-section's one share verbatim (the
 * cross-doc move words its own recovery). */
export const sameDocRepairFirstLead =
	"recovery: " +
	repairFirstCaveat(
		"this doc",
		"index damage from that state makes by-id deletes silently no-op behind success; a committed write re-upserts the tree's index rows",
	) +
	" — then ";

/** The batched route's cause-free lead — the parenthetical every
 * nothing-applied batch sentence shares: the kernel reports batch
 * failures only on the editor websocket, so the HTTP response carries no
 * failure reason. */
export const SILENT_BATCH_CAUSE_CLAUSE =
	"batch failures surface only on the editor websocket, which this response never carries";

/** The batched-delete flows' shared truncation tails — the two depth-bound
 * readings, kept as distinct fragments because they are distinct kernel
 * facts: on the survivor arm the walk's ABSENCE facts are unconfirmed
 * (survivors outrank truncation in the core, so a judged id is never
 * visible there); on the nothing-deleted arm the walk's PRESENCE facts
 * past the bound are inferred from the batch's rollback, not seen. Both
 * end with the reconcile-from-the-outline instruction — the outline tail
 * is the walk evidence. */
const ABSENCE_UNCONFIRMED_TAIL =
	"; the verification walk was depth-truncated, so absence past the bound is unconfirmed — see unconfirmedBlockIds and reconcile from the outline";
const PRESENCE_UNCONFIRMED_TAIL =
	"; the verification walk was depth-truncated, so deeper blocks' presence is inferred from the batch's rollback, not seen in the walk — reconcile from the outline";

/** The batched-delete flows' shared survivor envelope — the envelope half
 * of the `members-survived` arm: the absence split over the post-write
 * walk (the shared primitives projection), the payload key it selects
 * (`deletedBlockIds` on a complete walk — what the batch verifiably
 * deleted; `unconfirmedBlockIds` on a truncated one — absence is never
 * claimed past the bound), and the payload shape. The split rides the
 * caller's issued set, not the survivor list, and the two flows' sets
 * differ by verdict shape: delete-section splits its whole judged set,
 * while replace-section's leg splits the issued member set (its judged
 * set also counts cascade-covered descendants, which would error "tree
 * not found" on the by-id route the payload's ids address). No
 * partial-apply state rides this arm — survivors are acked-but-present
 * ids, not a not-yet-applied remainder. */
export function batchedSurvivorEnvelope(params: {
	mode: string;
	subject: string;
	survivedIds: string[];
	/** The id set the absence split runs over — the set the batch was
	 * issued against (delete-section: the whole judged closure including
	 * the heading; replace-section's leg: the members only). */
	splitSet: string[];
	/** The verdict's own post-write walk — the evidence the split and the
	 * truncation reading certify, never a re-fetch. */
	walk: WalkedTree;
	recovery: string;
	kb: string;
	/** The flow's own verdict key(s), spread verbatim. */
	extra: VerdictKey;
	/** The echo tail served from the verdict's own walk. */
	tail: Record<string, unknown>;
}): Envelope {
	const split = partitionByAbsence(params.splitSet, params.walk);
	return errorEnvelope(
		`${params.mode} failed: the delete batch acked but ${params.survivedIds.length} ${params.subject} are still present ('${params.survivedIds.join("', '")}') — a silent no-op behind HTTP success; ${params.recovery}` +
			(split.kind === "unconfirmed" ? ABSENCE_UNCONFIRMED_TAIL : ""),
		{
			kb: params.kb,
			...params.extra,
			survivedIds: params.survivedIds,
			...(split.kind === "unconfirmed"
				? { unconfirmedBlockIds: split.unconfirmedAbsentIds }
				: { deletedBlockIds: split.absentIds }),
			...params.tail,
		},
	);
}

/** The batched-delete flows' shared nothing-deleted envelope — the
 * envelope half of the all-or-nothing arm: the sentence (whose judged
 * count is derived here from the judged set it also carries) and the
 * payload shape. The outline tail is the walk evidence. */
export function batchedNothingDeletedEnvelope(params: {
	mode: string;
	observation: string;
	recovery: string;
	/** The post-write walk — its completeness is the truncation reading.
	 * Presence past a depth bound is inferred from the batch's rollback,
	 * not seen. */
	walk: WalkedTree;
	kb: string;
	/** The flow's own verdict key(s), spread verbatim. */
	extra: VerdictKey;
	/** The judged set the walk showed still present. */
	judgedBlockIds: string[];
	/** The echo tail served from the verdict's own walk. */
	tail: Record<string, unknown>;
}): Envelope {
	return errorEnvelope(
		`${params.mode} did not apply: nothing was deleted — the post-write walk shows ${params.observation} (${params.judgedBlockIds.length} judged) — and the kernel reported no reason over HTTP (${SILENT_BATCH_CAUSE_CLAUSE}); ${params.recovery}` +
			(params.walk.incomplete ? PRESENCE_UNCONFIRMED_TAIL : ""),
		{
			kb: params.kb,
			...params.extra,
			judgedBlockIds: params.judgedBlockIds,
			...params.tail,
		},
	);
}

/** The reconcile instruction the post-walk-truncated batch receipts
 * share verbatim — the agent checks the envelope's unconfirmedBlockIds
 * set against the attached outline(s). */
export const UNCONFIRMED_SET_RECONCILE =
	"check the delete set (unconfirmedBlockIds) against the attached outline";

/** The batched route's post-walk-truncated receipt — the mutation acked,
 * but the verification walk hit the document's depth bound, so the
 * judged set's absence facts are unconfirmed. The sentence that stops an
 * agent re-running a possibly-applied batch: the
 * status phrase, the depth-bound clause, the do-not-re-run clause and
 * the payload shape are fixed here; each site supplies its own
 * observation, question and reconcile instruction. Never ok, never a
 * rollback — the same "may be applied, judgment missing" posture the
 * walk-failed arm renders through finishWrite. The single-op delete's
 * own arm words separately in writeDelete (a per-route recovery
 * doctrine, not this frame). */
export function appliedButUnverifiedEnvelope(input: {
	mode: string;
	/** What the flow observed before the walk truncated — the ack posture
	 * or the landed fact the walk could not see through. */
	observation: string;
	/** The question the truncated walk could not answer. */
	question: string;
	/** The reconcile instruction — names the unconfirmedBlockIds payload
	 * where the agent checks the set against the attached outline(s). */
	reconcile: string;
	kb: string;
	/** The judged set whose absence no complete walk verified — the
	 * receipt's whole unconfirmed half. */
	unconfirmedBlockIds: string[];
	/** The flow's own verdict key(s), spread verbatim. */
	extra: VerdictKey;
	/** The echo tail served from the verdict's own walk(s) — the evidence
	 * it certifies, never a re-fetch. */
	tail: Record<string, unknown>;
}): Envelope {
	return errorEnvelope(
		`${input.mode} applied but unverified: ${input.observation}, but the verification walk hit the document's depth bound — whether ${input.question} could not be confirmed. Do NOT re-run; ${input.reconcile} before any cleanup`,
		{
			kb: input.kb,
			...input.extra,
			...partialApplyMarker,
			verificationFailed: true,
			unconfirmedBlockIds: input.unconfirmedBlockIds,
			...input.tail,
		},
	);
}
