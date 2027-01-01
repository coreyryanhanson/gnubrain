// The read-side integration cases — search/query pins, the title-guard
// kernel round-trip, and nested-mint + duplicate disambiguation with
// tool-path verified-create. Runs against the
// live pinned kernel over the shared fixtures; opt-in with
// SIYUAN_INTEGRATION=1, never in CI.

import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { guardExactStmt, SiYuanKernelClient } from "siyuan-kernel-primitives";
import { createFakeCtx, createFakePi } from "../helpers/fakePi.js";
import { ContentBaselines } from "../../baselines.js";
import { CircuitBreaker } from "../../breaker.js";
import { registerReadToolsAndToolset } from "../../tools.js";
import { registerWriteToolAndToolset } from "../../write.js";
import { createWriteGrantState } from "../../writeConfirm.js";
import { type SessionValidation } from "../../validation.js";
import {
	INTEGRATION,
	LIVE_TIMEOUT,
	TOKEN,
	awaitSearchable,
	mintDoc,
	pollUntil,
	setupFixtures,
	type IntegrationFixtures,
} from "./harness.js";

describe.skipIf(!INTEGRATION || TOKEN === "")("read-side cases", () => {
	let fixtures: IntegrationFixtures;
	let client: SiYuanKernelClient;
	// Unique-suffix stamp shared by every title in the run, so guard pins
	// never collide with earlier runs' leftovers in the fresh fixtures.
	const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
	let seq = 0;
	const unique = (stem: string): string => `${stem} ${stamp} ${++seq}`;

	beforeAll(async () => {
		fixtures = await setupFixtures();
		client = fixtures.client;
	}, LIVE_TIMEOUT);

	afterAll(async () => {
		if (fixtures === undefined) return;
		await fixtures.teardown();
	}, LIVE_TIMEOUT);

	/** Register the read tools on a fake pi, wired to a validation and the
	 * live client; returns a details-level runner. */
	function readSetup(validation: SessionValidation = fixtures.validation) {
		const { pi, runToolDetails } = createFakePi();
		registerReadToolsAndToolset(pi, {
			getValidation: () => validation,
			getKernel: () => client,
			breaker: new CircuitBreaker(),
			baselines: ContentBaselines.create(),
		});
		const { ctx } = createFakeCtx();
		return async (
			name: string,
			params: Record<string, unknown>,
		): Promise<Record<string, unknown> & { status: string }> =>
			runToolDetails(name, params, ctx);
	}

	/** Register kb_write over a create-call-counting view of the live client
	 * (prototype-chained, so the inherited methods keep their binding). */
	function writeSetup(validation: SessionValidation = fixtures.validation) {
		const createCalls: Record<string, unknown>[] = [];
		const kernel = Object.assign(Object.create(client), {
			createDocByParent: async (
				p: Parameters<SiYuanKernelClient["createDocByParent"]>[0],
			) => {
				createCalls.push(p as unknown as Record<string, unknown>);
				return client.createDocByParent(p);
			},
		}) as SiYuanKernelClient;
		const { pi, runToolDetails } = createFakePi();
		registerWriteToolAndToolset(pi, {
			getValidation: () => validation,
			getKernel: () => kernel,
			breaker: new CircuitBreaker(),
			grantState: createWriteGrantState(),
			baselines: ContentBaselines.create(),
		});
		const { ctx } = createFakeCtx({ select: async () => "Yes" });
		return {
			createCalls,
			run: async (
				params: Record<string, unknown>,
			): Promise<Record<string, unknown> & { status: string }> =>
				runToolDetails("kb_write", params, ctx),
		};
	}

	/** Envelope rows whether inline or spilled (a >64-row / >8k-char payload
	 * spills to the fullResultPath JSONL). */
	function rowsOf(env: Record<string, unknown>): Record<string, unknown>[] {
		if (Array.isArray(env.rows)) return env.rows;
		expect(env.fullResultPath).toBeDefined();
		return readFileSync(String(env.fullResultPath), "utf8")
			.split("\n")
			.filter((line) => line !== "")
			.map((line) => JSON.parse(line) as Record<string, unknown>);
	}

	// -------------------------------------------------------------------
	// Search + query pins
	// -------------------------------------------------------------------

	it(
		"kb_query/kb_search scoping shape — every row carries a fixture box",
		async () => {
			const read = readSetup();
			const q = await read("kb_query", {
				kb: ["fixture-a"],
				sql: "SELECT id, root_id, box, hpath, updated FROM blocks LIMIT 50",
			});
			expect(q.status).toBe("ok");
			for (const row of rowsOf(q)) {
				expect(row.box).toBe(fixtures.notebookIds.fixtureA);
			}

			const s = await read("kb_search", {
				kb: ["fixture-a"],
				query: "a",
			});
			expect(s.status).toBe("ok");
			for (const row of rowsOf(s)) {
				expect(row.kb).toBe("fixture-a");
			}
		},
		LIVE_TIMEOUT,
	);

	it(
		"recall-loop echo — a two-fixture search hit carries blockId/docId/resolved-KB/updated, and reads back",
		async () => {
			const term = unique("recall").replaceAll(" ", "-");
			await mintDoc(
				client,
				fixtures.notebookIds.fixtureA,
				unique("/recall-a"),
				`# recall a\n\nanchor ${term} in fixture a\n`,
			);
			await mintDoc(
				client,
				fixtures.notebookIds.fixtureB,
				unique("/recall-b"),
				`# recall b\n\nanchor ${term} in fixture b\n`,
			);
			await awaitSearchable(
				client,
				[fixtures.notebookIds.fixtureA, fixtures.notebookIds.fixtureB],
				term,
				2,
			);

			const read = readSetup();
			const res = await read("kb_search", {
				kb: ["fixture-a", "fixture-b"],
				query: term,
			});
			expect(res.status).toBe("ok");
			const rows = rowsOf(res);
			expect(rows.length).toBeGreaterThanOrEqual(2);
			expect(new Set(rows.map((r) => r.kb))).toEqual(
				new Set(["fixture-a", "fixture-b"]),
			);
			for (const row of rows) {
				expect(row.docId).toBeTruthy();
				expect(row.hpath).toBeTruthy();
				expect(String(row.updated)).toMatch(/^\d{14}$/);
			}
			// A hit's docId is directly consumable as kb_read.
			const hit = rows.find((r) => r.kb === "fixture-a")!;
			const readBack = await read("kb_read", {
				kb: "fixture-a",
				docId: hit.docId,
			});
			expect(readBack.status).toBe("ok");
			expect(readBack.docId).toBe(hit.docId);
		},
		LIVE_TIMEOUT,
	);

	it(
		"OR precedence under the scope splice — a top-level OR aggregate only reports fixture boxes",
		async () => {
			const read = readSetup();
			// If the box IN (...) splice lost its parenthesization, the OR's
			// right arm would escape the scoping predicate and out-of-scope
			// boxes would leak into the aggregate — aggregates are exempt from
			// the post-filter, so the leak would be visible here.
			const agg = await read("kb_query", {
				kb: ["fixture-a", "fixture-b"],
				sql: "SELECT box, COUNT(*) AS n FROM blocks WHERE type = 'p' OR type = 'h' GROUP BY box",
			});
			expect(agg.status).toBe("ok");
			const rows = rowsOf(agg);
			expect(rows.length).toBeGreaterThan(0);
			// Aggregates are exempt from the post-filter, so a leaked box would
			// be visible here — the box column carries the notebook id, never
			// the KB name (the KB name is the search echo's `kb` field).
			for (const row of rows) {
				expect([
					fixtures.notebookIds.fixtureA,
					fixtures.notebookIds.fixtureB,
				]).toContain(row.box);
				expect(Number(row.n)).toBeGreaterThan(0);
			}
			// AND-precedence control: the same aggregate per type — n(p) + n(h)
			// must equal the OR total (types are single-valued).
			const perType = await read("kb_query", {
				kb: ["fixture-a", "fixture-b"],
				sql: "SELECT type, COUNT(*) AS n FROM blocks WHERE type IN ('p', 'h') GROUP BY type",
			});
			expect(perType.status).toBe("ok");
			const byType = new Map(
				rowsOf(perType).map((r) => [String(r.type), Number(r.n)]),
			);
			const expected = (byType.get("p") ?? 0) + (byType.get("h") ?? 0);
			expect(rows.reduce((sum, r) => sum + Number(r.n), 0)).toBe(expected);
		},
		LIVE_TIMEOUT,
	);

	// -------------------------------------------------------------------
	// Title-guard kernel round-trip — the refusal-side title preflight facts
	// are unit-pinned zero-kernel in writeGuard.test.ts; what stays live is
	// the clean-title round-trip and the kernel's residual title refusal.
	// -------------------------------------------------------------------

	it(
		"a title the tool preflight passes still surfaces the kernel's invalidTitle refusal with same wording",
		async () => {
			const w = writeSetup();
			const r = await w.run({
				kb: "fixture-a",
				mode: "create",
				topic: `tab\tsep ${stamp}-${++seq}`,
				markdown: "never written",
			});
			expect(r.status).toBe("error");
			expect(r.reason).toBe("invalidTitle");
			expect(r.stage).toBe("validate");
			expect(r.message).toMatch(
				/create refused \(invalidTitle\): the kernel rejected the title — .+ — rephrase the title/,
			);
		},
		LIVE_TIMEOUT,
	);

	it(
		"renameDocByID mid-test — the guard re-finds by the new stored title",
		async () => {
			const w = writeSetup();
			const created = await w.run({
				kb: "fixture-a",
				mode: "create",
				topic: unique("Rename Original"),
				markdown: "body",
			});
			expect(created.status).toBe("ok");
			const docId = String(created.docId);

			const newTitle = unique("Renamed Title");
			await client.renameDocByID(docId, newTitle);
			await pollUntil(
				"renamed doc reaching the blocks index",
				async () =>
					(
						await client.query(
							guardExactStmt(fixtures.notebookIds.fixtureA, newTitle),
						)
					).length > 0,
			);

			const again = await w.run({
				kb: "fixture-a",
				mode: "create",
				topic: newTitle,
				markdown: "x",
			});
			expect(again.status).toBe("duplicate");
			expect((again.rows as Record<string, unknown>[])[0]!.docId).toBe(docId);
		},
		LIVE_TIMEOUT,
	);

	// -------------------------------------------------------------------
	// Nested-mint, duplicate disambiguation, verified-create
	// -------------------------------------------------------------------

	it(
		"nested create → echo → read → guard on re-create; stale parent fails loud",
		async () => {
			const w = writeSetup();
			const parent = await w.run({
				kb: "fixture-a",
				mode: "create",
				topic: unique("Nest Parent"),
				markdown: "parent body",
			});
			expect(parent.status).toBe("ok");

			const childTitle = unique("Nest Child");
			const child = await w.run({
				kb: "fixture-a",
				mode: "create",
				topic: childTitle,
				parentId: parent.docId,
				markdown: "child body",
			});
			expect(child.status).toBe("ok");
			expect(child.hpath).toBe(`${parent.hpath}/${child.title}`);

			const read = readSetup();
			const readBack = await read("kb_read", {
				kb: "fixture-a",
				docId: child.docId,
			});
			expect(readBack.status).toBe("ok");
			expect(readBack.hpath).toBe(child.hpath);

			const dup = await w.run({
				kb: "fixture-a",
				mode: "create",
				topic: childTitle,
				parentId: parent.docId,
				markdown: "x",
			});
			expect(dup.status).toBe("duplicate");
			expect(String(dup.message)).toContain(String(child.docId));

			// Stale/foreign parent: the kernel resolves the parent under the
			// create lock and refuses without minting a child document.
			const orphan = await w.run({
				kb: "fixture-a",
				mode: "create",
				topic: unique("Orphan"),
				parentId: "20240101120000-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
				markdown: "x",
			});
			expect(orphan.status).toBe("error");
			expect(orphan.reason).toBe("parentUnavailable");
			expect(orphan.stage).toBe("source");
			expect(String(orphan.message)).toMatch(
				/create refused \(parentUnavailable\): .*re-address/,
			);
			expect(w.createCalls).toHaveLength(3); // parent + child + refused orphan
		},
		LIVE_TIMEOUT,
	);

	it(
		"duplicate rows carry outlines + per-row spilled markdown; confirmNew third mint; deletes clear the guard",
		async () => {
			const w = writeSetup();
			const title = unique("Dup Pin");
			const d1 = await w.run({
				kb: "fixture-a",
				mode: "create",
				topic: title,
				markdown: `# ${title}

first body`,
			});
			expect(d1.status).toBe("ok");
			const d2 = await w.run({
				kb: "fixture-a",
				mode: "create",
				topic: title,
				markdown: `# ${title}

second body`,
				confirmNew: true,
			});
			expect(d2.status).toBe("ok");
			expect(d2.docId).not.toBe(d1.docId);

			// Third create, no confirmNew: a two-row duplicate stop with
			// outlines, spilled markdown, both docIds and the confirmNew exit.
			const stop = await w.run({
				kb: "fixture-a",
				mode: "create",
				topic: title,
				markdown: "third body",
			});
			expect(stop.status).toBe("duplicate");
			const rows = stop.rows as Record<string, unknown>[];
			expect(rows).toHaveLength(2);
			expect(String(stop.message)).toContain(String(d1.docId));
			expect(String(stop.message)).toContain(String(d2.docId));
			expect(String(stop.message)).toContain("confirmNew: true");
			for (const row of rows) {
				expect(String(row.outline).length).toBeGreaterThan(0);
				const md = readFileSync(String(row.markdownPath), "utf8");
				expect(md.length).toBeGreaterThan(0);
			}

			const d3 = await w.run({
				kb: "fixture-a",
				mode: "create",
				topic: title,
				markdown: `# ${title}

third body`,
				confirmNew: true,
			});
			expect(d3.status).toBe("ok");

			// Deletes via the tool; then the guard exact leg is clean again.
			for (const docId of [d1.docId, d2.docId, d3.docId]) {
				const del = await w.run({
					kb: "fixture-a",
					mode: "delete",
					docId,
					doc: true,
				});
				expect(del.status).toBe("ok");
			}
			const box = fixtures.notebookIds.fixtureA;
			await pollUntil(
				"deleted docs leaving the blocks index",
				async () =>
					(await client.query(guardExactStmt(box, title))).length === 0,
			);
			const d4 = await w.run({
				kb: "fixture-a",
				mode: "create",
				topic: title,
				markdown: "fourth body",
			});
			expect(d4.status).toBe("ok");
		},
		LIVE_TIMEOUT,
	);

	it(
		"guard-stop staging round-trip — markdownFile retry with confirmNew mints the staged body",
		async () => {
			const w = writeSetup();
			const title = unique("Stage Pin");
			const seed = await w.run({
				kb: "fixture-a",
				mode: "create",
				topic: title,
				markdown: "seed body",
			});
			expect(seed.status).toBe("ok");

			const bigBody = Array.from(
				{ length: 300 },
				(_, i) => `staging line ${i} for ${title}`,
			).join("\n\n");
			const stop = await w.run({
				kb: "fixture-a",
				mode: "create",
				topic: title,
				markdown: bigBody,
			});
			expect(stop.status).toBe("duplicate");
			const stagedPath = String(stop.stagedPath);
			expect(readFileSync(stagedPath, "utf8")).toBe(bigBody);

			const retry = await w.run({
				kb: "fixture-a",
				mode: "create",
				topic: title,
				markdownFile: stagedPath,
				confirmNew: true,
			});
			expect(retry.status).toBe("ok");
			// The layer-1 export round-trip call stays legal (the endpoint
			// remains on the identity surface) but no longer describes the
			// tool's read route — kb_read serves the walk-field body, which
			// carries neither frontmatter nor a title H1. The staged body
			// must still round-trip verbatim through the kernel.
			const back = await client.exportMarkdown(String(retry.docId));
			expect(back.content).toContain(bigBody);
		},
		LIVE_TIMEOUT,
	);

	it(
		"tool-path verified-create — guard matches first, no create call fires, the duplicate stop echoes the existing doc",
		async () => {
			const title = unique("Pre-Existing");
			const existing = await mintDoc(
				client,
				fixtures.notebookIds.fixtureA,
				`/${title}`,
				"existing body\n",
			);

			const w = writeSetup();
			const stop = await w.run({
				kb: "fixture-a",
				mode: "create",
				topic: title,
				markdown: "attempted body",
			});
			expect(stop.status).toBe("duplicate");
			expect(String(stop.message)).toContain(existing);
			expect((stop.rows as Record<string, unknown>[])[0]!.docId).toBe(existing);
			// No create call fired — the guard stopped before the mint.
			expect(w.createCalls).toHaveLength(0);
			// Single-row stop: the block-ID echo (straight edit) + spilled
			// markdown of the existing doc.
			const blockIds = stop.blockIds as Record<string, unknown>[];
			expect(Array.isArray(blockIds)).toBe(true);
			expect(blockIds.length).toBeGreaterThan(0);
			const md = readFileSync(
				String((stop.rows as Record<string, unknown>[])[0]!.markdownPath),
				"utf8",
			);
			expect(md).toContain("existing body");
		},
		LIVE_TIMEOUT,
	);
});
