// The create flow's title-guard stops: evidence/envelope construction for
// exact duplicate and near-match hits, plus guard-stop draft staging. These
// reads are presentation-only — the write never fires on a stop — so a
// vanished candidate degrades instead of discarding the stop. writeGuard
// owns the zero-kernel title preflight; writeCreate owns create
// orchestration and post-mint verdicts.

import {
	GUARD_NEAR_CAP,
	causeOf,
	docBody,
	firstChildContent,
	walkBlockTree,
	type GuardRow,
	type WalkedTree,
} from "siyuan-kernel-primitives";
import type { WriteKernelClient } from "siyuan-kernel-primitives/write";
import type { Envelope } from "./envelope.js";
import { spillFile, withRowPayload } from "./spill.js";
import { rememberServedRows, type ContentBaselines } from "./baselines.js";
import { serveOutlineFromWalk } from "./outline.js";

interface CreateGuardInput {
	sessionId: string;
	kernel: WriteKernelClient;
	name: string;
	body: string;
	/** True when the body came from markdownFile — staging is skipped. */
	bodyFromFile: boolean;
	baselines: ContentBaselines;
}

/** The guard-stop vanished-candidate swallow: a candidate deleted between
 * the guard query and its evidence read degrades to the fallback (empty
 * excerpt/markdown, row still shown) instead of discarding the whole stop.
 * Auth/rate-limit/network rethrow for runKbCall's classification. */
async function swallowVanished<T>(
	fn: () => Promise<T>,
	fallback: T,
): Promise<T> {
	try {
		return await fn();
	} catch (err) {
		// causeOf classifies the specific classes ahead of the SiYuanApiError
		// catch-all, so the swallow stays kernel-refusal-only even if layer 1
		// ever nests them under it.
		if (causeOf(err)?.kind !== "kernel") throw err;
		return fallback;
	}
}

export async function duplicateStop(
	input: CreateGuardInput,
	title: string,
	rows: GuardRow[],
): Promise<Envelope> {
	const { kernel, sessionId, name } = input;
	// Evidence rides the near tier's cap, not the exact leg's query cap
	// (GUARD_EXACT_CAP): each exact-tier candidate costs a walk + a body
	// read + a spill file, so a 64-duplicate stop must not fan out 64
	// kernel-heavy evidence reads for a payload the agent reads as a row
	// list. Slicing at the evidence cap keeps the stop bounded at any row
	// count — count and truncated below derive from the real overflow, never
	// from the query's truncated flag.
	const shown = rows.slice(0, GUARD_NEAR_CAP);
	const detailed: Record<string, unknown>[] = [];
	let firstTree: WalkedTree | undefined;
	for (const row of shown) {
		const docId = row.root_id;
		// Guard-stop evidence is presentation-only: the write never fires on
		// this path, so a candidate deleted between the guard query and these
		// reads degrades to an empty outline/excerpt (nearMatchStop's rule)
		// instead of discarding the whole duplicate stop. The strict posture
		// stays reserved for write-verification walks. One walk per row also
		// serves both the outline and (single-row) the block-ID payload —
		// never a second traversal of the same doc.
		const tree = await walkBlockTree(kernel, docId, {
			tolerateVanished: true,
		});
		firstTree ??= tree;
		// The stop serves heading content — seed the baselines so a follow-up
		// edit on a served heading verifies against what the agent saw here
		// (the anti-laundering invariant: baselines.ts), not against content
		// read at edit time.
		const outline = serveOutlineFromWalk(
			sessionId,
			"kb_write",
			tree,
			input.baselines,
		);
		const markdown = await swallowVanished(
			async () => (await docBody(kernel, docId)).body,
			"",
		);
		const markdownPath = spillFile(
			sessionId,
			"kb_write-candidate",
			markdown,
			"md",
		);
		detailed.push({
			docId,
			title: row.content,
			updated: row.updated,
			...outline,
			markdownPath,
		});
	}
	const docIds = detailed.map((d) => d.docId).join(", ");
	const count =
		rows.length > shown.length ? `${shown.length}+` : `${shown.length}`;
	const envelope: Envelope = {
		status: "duplicate",
		message:
			`${count} existing doc${shown.length === 1 ? "" : "s"} titled '${title}' in KB '${name}': ${docIds} — ` +
			`reconcile by docId (edit/append onto the wanted doc), or pass confirmNew: true to mint a conscious second doc`,
		kb: name,
		rows: detailed,
	};
	if (rows.length > shown.length) {
		envelope.truncated = `capped at ${GUARD_NEAR_CAP} candidates — refine the title`;
	}
	if (rows.length !== 1 || firstTree === undefined) {
		return stagedEnvelope(envelope, input);
	}
	// Single row: block IDs with content so the agent can go straight to
	// `edit` by blockId — reuses the outline walk already in hand.
	const blocks = firstTree.blocks.map((b) => ({
		blockId: b.id,
		type: b.type,
		content: b.content,
	}));
	// Same serve-time seeding as the outline above — blockIds is the
	// payload the agent is invited to edit by id. Seeding rides the walk
	// rows (the snapshot being served), not the payload, whose rows are
	// keyed blockId for the agent-facing vocabulary.
	rememberServedRows(input.baselines, firstTree.blocks);
	return stagedEnvelope(
		withRowPayload(envelope, sessionId, "kb_write-blocks", "blockIds", blocks),
		input,
	);
}

export async function nearMatchStop(
	input: CreateGuardInput,
	title: string,
	rows: GuardRow[],
	truncated: boolean,
): Promise<Envelope> {
	const { kernel, name } = input;
	const candidates: Record<string, unknown>[] = [];
	const visible = rows.slice(0, GUARD_NEAR_CAP);
	for (const row of visible) {
		// First child block's content — cheap and excerpt-only by design
		// (near-match tier). The document-order read itself lives in the
		// primitives; the swallow policy lives in swallowVanished.
		const firstParagraph = await swallowVanished(
			async () => (await firstChildContent(kernel, row.root_id)) ?? "",
			"",
		);
		candidates.push({
			docId: row.root_id,
			title: row.content,
			firstParagraph,
			updated: row.updated,
		});
	}
	const envelope: Envelope = {
		status: "near_matches",
		message:
			`near-matches exist for '${title}' in KB '${name}' — pass confirmNew: true to create anyway, ` +
			`or read an existing topic by docId and edit it`,
		kb: name,
		candidates,
	};
	if (truncated) {
		envelope.truncated = `capped at ${GUARD_NEAR_CAP} candidates — refine the title`;
	}
	return stagedEnvelope(envelope, input);
}

/** Guard-stop draft staging: an inline body is staged so the retry
 * travels by path (~25 tokens) instead of re-transmitting the full draft.
 * Creates that already used markdownFile stage nothing. */
function stagedEnvelope(envelope: Envelope, input: CreateGuardInput): Envelope {
	if (input.bodyFromFile) return envelope;
	const stagedPath = spillFile(input.sessionId, "draft", input.body, "md");
	envelope.stagedPath = stagedPath;
	envelope.message += ` — body staged at ${stagedPath}; retry with markdownFile: '${stagedPath}'`;
	return envelope;
}
