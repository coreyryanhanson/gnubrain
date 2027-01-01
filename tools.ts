// read tools — kb_query / kb_search / kb_read — and the read toolset.
// Every call routes through the shared gate (shape → breaker → cooldown → kb
// param); kernel errors classify in runKbCall. Scoping is tool-owned: the
// agent never writes box IDs or notebook IDs, and search's aux params are
// rejected at the schema. Kernel primitives live in siyuan-kernel-primitives;
// the SQL certification layer in sqlScope.ts.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { defineToolset, type Toolset, type ToolsetSpec } from "pi-tool-masking";
import { Type } from "typebox";
import { rememberServedRows, type ContentBaselines } from "./baselines.js";
import { READ_TOOLSET_ID } from "./toolsetIds.js";
import {
	errorEnvelope,
	type Envelope,
	noSuchDocEnvelope,
	refusedEnvelope,
	textResult,
} from "./envelope.js";
import { runGatedTool, shapeRefusal, type SessionHooks } from "./gate.js";
import {
	EMPTY_SCOPE_MESSAGE,
	NOT_READY_VALIDATION,
	resolveBox,
	scopeUnavailableMessage,
} from "./kbScope.js";
import {
	hPathByID,
	keywordSearchBoxes,
	ownership,
	readDoc,
	type KernelReadClient,
} from "siyuan-kernel-primitives";
import { RESULT_LIMIT } from "./limits.js";
import {
	inlineOrSpill,
	spillPointer,
	spillPointerSuffix,
	withRowPayload,
} from "./spill.js";
import {
	certifySelect,
	postFilterRows,
	QUERYABLE_TABLES,
	rebuildWithScope,
	reparse,
	tableListPhrase,
	verifyRebuilt,
} from "./sqlScope.js";
import { serveOutlineFromWalk } from "./outline.js";
import type { SessionValidation } from "./validation.js";

// ---------------------------------------------------------------------------
// kb_query
// ---------------------------------------------------------------------------

// The Tables block and the FROM wording derive from QUERYABLE_TABLES
// (sqlScope.ts) so a new cert table updates the enforcement, the refusal
// sentences, and this description from one edit.
const TABLES_BLOCK = Object.entries(QUERYABLE_TABLES)
	.map(([name, columns]) => `- ${name}: ${columns}`)
	.join("\n");

const QUERY_DESCRIPTION = `SQL over the GNUbrain knowledge base (SQLite, executed readonly). Pass kb as an array of KB names; the tool scopes every statement with box IN (...) itself — never write box.

Tables:
${TABLES_BLOCK}

Discovery pattern: include hpath in discovery SELECTs — SELECT id, root_id, box, hpath, updated FROM blocks WHERE ... — every row then carries the docId (root_id) that kb_read and the write tools consume, its per-row KB attribution (box), and its recency (updated).

Spill keys: under the inline budget the result rows ride the envelope as \`rows\`; above it the envelope carries \`preview\` (newline-boundary cut) plus \`fullResultPath\` (the full JSONL).

Rules: exactly one top-level SELECT; FROM ${tableListPhrase()} only; single-table FROM (no JOINs, subqueries, CTEs, UNION, or HAVING). LIMIT is injected as ${RESULT_LIMIT} when absent; an agent-supplied LIMIT passes through uncapped. Aggregate queries (COUNT/GROUP BY) are allowed — their rows carry no box and are exempt from re-scoping.`;

function registerQueryTool(
	pi: ExtensionAPI,
	hooks: SessionHooks<KernelReadClient>,
) {
	pi.registerTool({
		name: "kb_query",
		label: "KB Query",
		description: QUERY_DESCRIPTION,
		parameters: Type.Object(
			{
				kb: Type.Array(Type.String(), {
					description: "KB name(s) to query — must be in the active scope",
				}),
				sql: Type.String({
					description: `One SELECT statement over the ${tableListPhrase()} table`,
				}),
			},
			// Reject invented params at schema level so the calling model learns
			// immediately. kb_write deliberately omits this flag — its runtime
			// check (modeVerdict) enforces the same strictness while
			// exempting confirmNew on create only.
			{ additionalProperties: false },
		),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const envelope = await runGatedTool(
				hooks,
				params.kb,
				"array",
				async (kernel, validation, names) => {
					const boxes = names.map((n) => resolveBox(n, validation));
					const certified = certifySelect(params.sql);
					if (!certified.ok) {
						return refusedEnvelope(certified.reason);
					}
					const rebuilt = rebuildWithScope(certified.ast, boxes);
					const reparsed = reparse(rebuilt.stmt);
					const problem = verifyRebuilt(
						reparsed,
						boxes,
						rebuilt.originalWhere,
						rebuilt.limit,
					);
					if (problem !== undefined) {
						return errorEnvelope(`internal: ${problem}`);
					}
					const rows = await kernel.query(rebuilt.stmt);
					return buildQueryEnvelope(
						ctx.sessionManager.getSessionId(),
						names,
						boxes,
						rows,
						rebuilt.limit,
						hooks.baselines,
					);
				},
			);
			return textResult(envelope);
		},
	});
}

function buildQueryEnvelope(
	sessionId: string,
	names: string[],
	boxes: string[],
	rows: Record<string, unknown>[],
	limit: number,
	baselines: ContentBaselines,
): Envelope {
	const { kept, dropped } = postFilterRows(rows, boxes);
	// Served-content baselines: any kept row that selected id + content
	// becomes a precondition baseline (including refs-table rows with
	// synthetic ids; content-less projections are skipped by
	// rememberServedRows).
	rememberServedRows(baselines, kept);
	const envelope: Envelope = {
		status: "ok",
		message: `${kept.length} rows`,
		kb: names,
		boxes,
		count: kept.length,
	};
	if (dropped > 0) envelope.postFiltered = true;
	// Truncation fires when kept + dropped reaches the limit — a window
	// filled with out-of-scope rows must still signal in-scope rows beyond it.
	// The marker counts post-filter rows, never pre-filter ones.
	// A negative LIMIT is sqlite's "no limit" — never truncate-flagged.
	const payload = withRowPayload(envelope, sessionId, "kb_query", "rows", kept);
	if (limit > 0 && kept.length + dropped >= limit) {
		// Inline rows already carry the full result — the pointer only earns
		// its keep when the payload spilled.
		const pointer = spillPointerSuffix(payload.fullResultPath);
		payload.truncated = `${limit} rows — refine the query${pointer}`;
	}
	return payload;
}

// ---------------------------------------------------------------------------
// kb_search — per-KB fan-out
// ---------------------------------------------------------------------------

const SEARCH_DESCRIPTION = `Full-text search across GNUbrain knowledge bases. Pass kb as an array of KB names; the tool fans out one scoped kernel call per KB and merges results. Every row echoes blockId, docId (the doc root_id kb_query's raw SQL rows carry), hpath, kb (the resolved KB name), and updated. Search is the discovery step: a hit is directly consumable as kb_read { kb, docId }.`;

function registerSearchTool(
	pi: ExtensionAPI,
	hooks: SessionHooks<KernelReadClient>,
) {
	pi.registerTool({
		name: "kb_search",
		label: "KB Search",
		description: SEARCH_DESCRIPTION,
		parameters: Type.Object(
			{
				kb: Type.Array(Type.String(), {
					description: "KB name(s) to search — must be in the active scope",
				}),
				query: Type.String({ description: "Full-text search query" }),
			},
			// The route's method/types/orderBy/groupBy are tool-owned — one
			// schema constraint closes the SQL-smuggling bypass.
			{ additionalProperties: false },
		),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const envelope = await runGatedTool(
				hooks,
				params.kb,
				"array",
				(kernel, validation, names) =>
					runSearchFanOut(
						ctx.sessionManager.getSessionId(),
						kernel,
						validation,
						names,
						params.query,
					),
			);
			return textResult(envelope);
		},
	});
}

export async function runSearchFanOut(
	sessionId: string,
	kernel: KernelReadClient,
	validation: SessionValidation,
	names: string[],
	query: string,
): Promise<Envelope> {
	// One kernel call per resolved KB rides the barrel's keywordSearchBoxes — the
	// shared pre-filter window (a hit-rich KB silently dropping the other
	// KBs' matches) is kernel behavior the primitives own; this side owns
	// resolve, echo, and spill.
	const results = await keywordSearchBoxes(kernel, {
		query,
		boxIds: names.map((name) => resolveBox(name, validation)),
		pageSize: RESULT_LIMIT,
	});
	const merged: Record<string, unknown>[] = [];
	let dropped = 0;
	let truncatedKBs = 0;
	let truncatedRows = 0;
	for (const [i, name] of names.entries()) {
		const box = results[i];
		if (box === undefined) {
			throw new Error("internal: search fan-out lost a box result");
		}
		dropped += box.dropped;
		if (box.hidden > 0) truncatedKBs++;
		truncatedRows += box.hidden;
		// Echo contract: blockId, docId, hpath, kb → resolved KB name,
		// updated — the tool vocabulary, never raw kernel names.
		for (const block of box.rows) {
			merged.push({
				blockId: block.id,
				docId: block.rootID,
				hpath: block.hPath,
				kb: name,
				updated: block.updated,
			});
		}
	}
	const envelope: Envelope = {
		status: "ok",
		message: `${merged.length} rows across ${names.length} KB${names.length === 1 ? "" : "s"}`,
		kb: names,
		count: merged.length,
	};
	if (dropped > 0) envelope.postFiltered = true;
	const payload = withRowPayload(
		envelope,
		sessionId,
		"kb_search",
		"rows",
		merged,
	);
	if (truncatedKBs > 0) {
		// Inline rows already carry the full served result and the hidden
		// rows sit beyond the kernel window — no file can hold them, so the
		// pointer only earns its keep when the payload spilled.
		const pointer = spillPointerSuffix(payload.fullResultPath);
		payload.truncated = `${truncatedRows} rows — truncated in ${truncatedKBs} of ${names.length} KBs${pointer}`;
	}
	return payload;
}

// ---------------------------------------------------------------------------
// kb_read — the barrel's body read (the walk-served stored body) + outline
// ---------------------------------------------------------------------------

const READ_DESCRIPTION = `Fetch a GNUbrain doc: its stored body as markdown plus a heading→block-ID outline. Pass kb (one KB name) and docId — a docId echoed by kb_search or a root_id from kb_query's raw SQL rows, never an invented ID. The ownership check doubles as the scope check: a docId from another KB returns no rows. Call with kb: "kbs" to list active KBs (no docId, no kernel call). The body is body-only — no YAML frontmatter, no doc-title H1 (the title is the last segment of the hpath echo); doc tags and dates stay queryable via the root row (tag, created, updated) in kb_query. The body is the body source for kb_write: every byte served is a body byte, so feeding it back to a write mode is the supported round-trip, not a corruption path. Refs render in their stored ((id "text")) form — the id inside is readable; pass it to kb_read's by-id form to resolve the target's containing doc and content. Query embeds render as their verbatim script and stay live. Block-level IAL ({: name="…"} attributes on whole blocks) is never carried — faithful whole-doc serialization is kernel-native territory (.sy export), not this surface's job. Over the inline budget \`content\` is an incomplete body prefix with no in-band marker: write back the complete body from \`fullResultPath\` (via kb_write's \`markdownFile\`), never the preview itself; the pointer sentence rides \`message\`. Spill keys: the inline \`outline\` gains \`fullOutlinePath\` (full heading rows, JSONL) and \`fullResultPath\` carries the full body whenever the payload exceeds the inline budget. An empty body is named in \`message\`. Outline notation: heading level as \`#\`…\`######\`, prefixed by the enclosing container outermost-first (\`>\` quote, \`-\` list item, \`c\` callout, \`s\` superblock, \`t\` tab), glued to the level marks and ending in \`→ <blockID>\`; the first space divides placement notation from the title; a bracketed token (\`[tabs]\`, \`[unnamed]\`, or the wire type itself) is the notation for a container with no defined glyph, and containers the kernel refuses as a write target are additionally marked \`(not targetable)\`.`;

/**
 * The `kbs` discovery form: `kb_read` with `kb: "kbs"` returns
 * the active KB set without touching the kernel. The echoed `kb: "kbs"` is a
 * reserved marker, not a real KB — a deliberate exception to the
 * success-echo contract; the payload rides in `names`. The marker is
 * identical in every form (populated, empty, rate-limit-skipped, or
 * listing-failed scope) so a consumer branching on it never sees a shape it
 * didn't expect.
 */
function kbsDiscoveryEnvelope(validation: SessionValidation): Envelope {
	// A skipped or listing-failed validation has an empty scope; "no KBs in
	// scope" would misstate it — the set is unknown, not empty — so the
	// shared cause names itself instead.
	const unavailable = scopeUnavailableMessage(validation);
	if (unavailable !== undefined) {
		return {
			status: "ok",
			kb: "kbs",
			message: unavailable,
			names: [],
		};
	}
	return {
		status: "ok",
		kb: "kbs",
		message:
			validation.scope.length > 0
				? validation.scope.join(", ")
				: EMPTY_SCOPE_MESSAGE,
		names: [...validation.scope],
	};
}

function registerReadTool(
	pi: ExtensionAPI,
	hooks: SessionHooks<KernelReadClient>,
) {
	pi.registerTool({
		name: "kb_read",
		label: "KB Read",
		description: READ_DESCRIPTION,
		parameters: Type.Object(
			{
				kb: Type.String({
					description:
						"KB name the doc belongs to — must be in the active scope, or the reserved discovery name 'kbs' to list active KBs",
				}),
				// Optional so the kb: "kbs" discovery form passes schema validation;
				// a real read with no docId is refused inside the gated op.
				docId: Type.Optional(
					Type.String({
						description:
							"Document root block ID (docId from kb_search rows, root_id from kb_query rows)",
					}),
				),
			},
			// kb_read has no runtime shape check, so the schema is the only
			// defense against invented params. kb_write deliberately omits this
			// flag — modeVerdict enforces the same strictness at runtime
			// while exempting confirmNew on create only.
			{ additionalProperties: false },
		),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const validation = hooks.getValidation();
			if (validation === undefined) {
				return textResult(errorEnvelope(NOT_READY_VALIDATION));
			}
			// Discovery short-circuit (kb: "kbs"): ahead of breaker/cooldown —
			// discovery succeeds while the breaker is tripped or a lockout is
			// armed and leaves the breaker state untouched. It cannot route
			// through guardCall/runKbCall/runGatedTool: guardCall's pinned order
			// fuses shape → breaker → cooldown and cannot stop between them, and
			// runKbCall's success path would reset the breaker counter. The shape
			// leg rides the shared kernel-free helper (gate.ts shapeRefusal).
			if (params.kb === "kbs") {
				const shape = shapeRefusal(validation);
				if (shape !== null) return textResult(shape);
				return textResult(kbsDiscoveryEnvelope(validation));
			}
			const envelope = await runGatedTool(
				hooks,
				params.kb,
				"single",
				(kernel, validation, names) => {
					// The missing-docId refusal lives inside the gated op, after
					// the gate resolved a valid kb: a typo'd kb with no docId must
					// get the unknown-KB rejection, not the guidance. Returned as
					// refused (never thrown) — an op-internal refusal that never
					// touched the kernel, so runKbCall skips recordSuccess and the
					// consecutive-auth-failure count survives. Never answered with
					// a doc listing or metrics: a success-shaped payload would mask
					// the lost-docId mistake the call almost always is.
					const docId = params.docId;
					if (docId === undefined || docId === "") {
						return refusedEnvelope(
							`docId is required to read a doc. List docs via kb_query ` +
								`(SELECT id, root_id, hpath FROM blocks WHERE type = 'd'), ` +
								`KB stats via a kb_query aggregate, or list active KBs ` +
								`with kb: "kbs".`,
						);
					}
					return runRead(
						ctx.sessionManager.getSessionId(),
						kernel,
						validation,
						names[0] as string,
						docId,
						hooks.baselines,
					);
				},
			);
			return textResult(envelope);
		},
	});
}

export async function runRead(
	sessionId: string,
	kernel: KernelReadClient,
	validation: SessionValidation,
	name: string,
	docId: string,
	baselines: ContentBaselines,
): Promise<Envelope> {
	const boxId = resolveBox(name, validation);
	// The kernel route takes a bare stmt (no bind params), so trusted ids
	// ride escaped literals (the primitives' ownership read).
	const rootId = await ownership(kernel, boxId, docId);
	if (rootId === undefined) {
		return noSuchDocEnvelope(name, docId);
	}
	// One getChildBlocks call serves the body and the walk's depth-1 rows
	// from one tree snapshot; the walk's deeper frames are later reads.
	// The root call runs strict (a vanished root propagates
	// as the kernel-refused error), the recursive branches tolerate exactly
	// as the read outline always has — the deep outline's incompleteness
	// marker rides the walk facts. The hpath echo rides the live-tree read
	// (hPathByID), never the SQL index whose blocks.hpath lags a move.
	const doc = await readDoc(kernel, rootId);
	const hpath = await hPathByID(kernel, rootId);
	const envelope: Envelope = {
		status: "ok",
		message:
			doc.children.length === 0
				? `empty body from ${hpath} — the same empty shape serves a genuinely empty doc, a childless block id, and an in-store tree that failed to load; confirm the target via kb_search/kb_query before acting on it`
				: `${doc.body.length} chars from ${hpath}`,
		kb: name,
		docId: rootId,
		hpath,
	};
	if (doc.omittedEmpty > 0) envelope.omittedEmpty = doc.omittedEmpty;

	const outline = serveOutlineFromWalk(sessionId, "kb_read", doc, baselines);
	Object.assign(envelope, outline);

	// read budget: the spill mechanism is the only limit — large docs spill
	// in full while the inline result keeps the newline-boundary preview.
	// content stays pure body bytes in both arms; the pointer sentence rides
	// message beside fullResultPath, never content — a paste-back of what
	// the agent sees must be body bytes at any doc size.
	const { inline, spillPath } = inlineOrSpill(
		sessionId,
		"kb_read",
		doc.body,
		"md",
	);
	envelope.content = inline;
	if (spillPath !== undefined) {
		envelope.fullResultPath = spillPath;
		envelope.message += `; ${spillPointer(doc.body.length - inline.length, spillPath)}`;
	}
	return envelope;
}

// ---------------------------------------------------------------------------
// Toolset (tool-masking record)
// ---------------------------------------------------------------------------

const READ_TOOLSET_PERSIST_KEY = "toolset-state:gnubrain.read";

/** Exported for intent-reading surfaces (`/kb status` state lines and
 * toggle comparisons in toolsets.ts): per the masking library's contract,
 * display state reads intent (`effectiveEnabled` over this spec). The
 * status-bar glyph intentionally reads observation (`isEnabled`) to
 * reflect the actually active tools. */
export const READ_TOOLSET_SPEC: ToolsetSpec = {
	id: READ_TOOLSET_ID,
	label: "GNUbrain KB reads",
	names: new Set(["kb_query", "kb_search", "kb_read"]),
	persistKey: READ_TOOLSET_PERSIST_KEY,
	defaultEnabled: true,
};

/** Register the three read tools and declare the read toolset: the
 * toolset exists so the surface is maskable from day one — default behavior
 * unchanged; /kb tools read|write|off sets the toolsets at runtime. */
export function registerReadToolsAndToolset(
	pi: ExtensionAPI,
	hooks: SessionHooks<KernelReadClient>,
): Toolset {
	registerQueryTool(pi, hooks);
	registerSearchTool(pi, hooks);
	registerReadTool(pi, hooks);
	return defineToolset(pi, READ_TOOLSET_SPEC);
}
