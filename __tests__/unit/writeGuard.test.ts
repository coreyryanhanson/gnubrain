// writeGuard tests — title preflight rejections and the execute-driven
// title guard cases (duplicate/near stops, confirmNew bypass) through
// the registered kb_write tool via the shared harness. The pure pattern
// cases (LIKE escaping, verbatim stored-form patterns, near-match
// variants, statement shapes) live in siyuan-kernel-primitives, beside
// the builders.

import { describe, expect, it } from "vitest";
import { GUARD_EXACT_CAP, GUARD_NEAR_CAP } from "siyuan-kernel-primitives";
import { statementKind } from "siyuan-kernel-primitives/testing";
import { validateTitlePreflight } from "../../writeGuard.js";
import { DEFAULT_CHILDREN, base, setup } from "./writeHarness.js";

describe("title preflight policy", () => {
	it("rejects each tool-policy violation with its message and zero kernel calls", async () => {
		const cases: [string, string][] = [
			[" ", "empty after trim"],
			["a/b", "contains '/'"],
		];
		for (const [topic, expected] of cases) {
			const { execute, calls } = setup();
			const r = await execute({ ...base, topic });
			expect(r.status).toBe("refused");
			expect(r.message).toContain(expected);
			expect(calls).toHaveLength(0);
		}
	});

	it("trims before validating and leaves kernel-owned boundaries to kernel validation", () => {
		const preflight = validateTitlePreflight(" Docker Networking ");
		expect(preflight.ok && preflight.title).toBe("Docker Networking");
		for (const topic of [".", "..", "x".repeat(513), "has\ttab"]) {
			expect(validateTitlePreflight(topic).ok).toBe(true);
		}
	});
});

describe("title guard", () => {
	it("runs the guard legs scoped to the resolved notebook", async () => {
		const { execute, calls } = setup({
			config: {
				exactRows: [
					{
						id: "d1",
						root_id: "d1",
						content: "docker networking",
						updated: "20260101120000",
					},
				],
			},
		});
		const r = await execute({ ...base, topic: "docker networking" });
		expect(r.status).toBe("duplicate");
		// The tool-side half of the guard: the KB resolution scopes the
		// statement to the registered notebook. The statement shapes (the
		// exact-leg equality, LIKE folding, the LIMIT) are falsified
		// down-repo in the primitives, beside the builders.
		const exact = calls.find((c) => c.method === "query");
		expect(String(exact?.args)).toContain("box = 'nb-r'");
	});

	it("duplicate stop caps evidence reads and names the truncation at the evidence cap", async () => {
		const exactRows = Array.from({ length: GUARD_EXACT_CAP + 1 }, (_, i) => ({
			id: `d${i}`,
			root_id: `d${i}`,
			content: "Docker Networking",
			updated: "20260101120000",
		}));
		const { execute, calls } = setup({ config: { exactRows } });
		const r = await execute({ ...base });
		expect(r.status).toBe("duplicate");
		// Evidence rides the near tier's cap, not the exact leg's query cap —
		// a walk plus a markdown export per row — while the count reads "20+"
		// and the truncated marker carries the cap.
		expect(r.rows as unknown[]).toHaveLength(GUARD_NEAR_CAP);
		expect(r.message).toContain(`${GUARD_NEAR_CAP}+ existing docs`);
		expect(r.truncated).toContain(`capped at ${GUARD_NEAR_CAP}`);
		// The cap bounds the fan-out, not just the rendering: only the shown
		// candidates may cost their walk + body read.
		const walked = new Set(
			calls.filter((c) => c.method === "getChildBlocks").map((c) => c.args),
		);
		expect(walked.size).toBeLessThanOrEqual(GUARD_NEAR_CAP);
	});

	it("separator-only titles create instead of failing on malformed SQL", async () => {
		const { execute, calls } = setup();
		const r = await execute({ ...base, topic: "-" });
		expect(r.status).toBe("ok");
		expect(calls.some((c) => c.method === "createDocByParent")).toBe(true);
	});

	it("exact stop: uniform duplicate for multi-row, all rows + per-row markdown spills", async () => {
		const { execute } = setup({
			config: {
				exactRows: [
					{
						id: "d1",
						root_id: "d1",
						content: "Docker Networking",
						updated: "20260101120000",
					},
					{
						id: "d2",
						root_id: "d2",
						content: "Docker Networking",
						updated: "20260102090000",
					},
				],
			},
		});
		const r = await execute({ ...base });
		expect(r.status).toBe("duplicate");
		const rows = r.rows as { docId: string; markdownPath: string }[];
		expect(rows).toHaveLength(2);
		for (const row of rows) {
			expect(row.docId).toMatch(/^d[12]$/);
			expect(row.markdownPath).toMatch(/kb_write-candidate-[0-9a-f]{16}\.md$/);
		}
		expect(r.blockIds).toBeUndefined();
		// Message names all docIds and the confirmNew exit.
		expect(r.message).toContain("d1, d2");
		expect(r.message).toContain("confirmNew: true");
	});

	it("single-row duplicate adds the block-ID echo", async () => {
		const { execute } = setup({
			config: {
				exactRows: [
					{
						id: "d1",
						root_id: "d1",
						content: "Docker Networking",
						updated: "20260101120000",
					},
				],
				fallbackChildren: DEFAULT_CHILDREN,
			},
		});
		const r = await execute({ ...base });
		expect(r.status).toBe("duplicate");
		const blocks = r.blockIds as { blockId: string; content: string }[];
		expect(blocks[0]?.blockId).toBe("h1");
		expect(blocks[0]?.content).toBe("Heading");
		// The row vocabulary is the frozen agent-facing one (blockId, not the
		// kernel's raw id) — same promise the search-row contract pins.
		expect(Object.keys(blocks[0] ?? {})).toEqual([
			"blockId",
			"type",
			"content",
		]);
	});

	it("near-match stop: excerpt-only candidates, no candidate spill, cap + marker", async () => {
		const nearRows = Array.from({ length: 21 }, (_, i) => ({
			id: `d${i}`,
			root_id: `d${i}`,
			content: `docker networking part ${i}`,
			updated: "20260101120000",
		}));
		const { execute, calls } = setup({
			config: {
				nearRows,
				fallbackChildren: [
					{ id: "p1", type: "p", subType: "", content: "first para" },
				],
			},
		});
		const r = await execute({ ...base });
		expect(r.status).toBe("near_matches");
		const candidates = r.candidates as {
			docId: string;
			firstParagraph: string;
			markdownPath?: string;
		}[];
		expect(candidates).toHaveLength(20);
		expect(candidates[0]?.firstParagraph).toBe("first para");
		for (const c of candidates) {
			expect(c.markdownPath).toBeUndefined();
		}
		expect(r.truncated).toContain("capped at 20");
		// Guard ran both legs: exact (empty) then near.
		const stmts = calls.filter((c) => c.method === "query");
		expect(stmts.length).toBe(2);
		expect(String(stmts[1]?.args)).toContain("OR content LIKE");
	});

	it("confirmNew bypasses both guard legs (zero guard queries)", async () => {
		const { execute, calls } = setup({
			config: {
				exactRows: [
					{
						id: "d1",
						root_id: "d1",
						content: "Docker Networking",
						updated: "20260101120000",
					},
				],
			},
		});
		const r = await execute({ ...base, confirmNew: true });
		expect(r.status).toBe("ok");
		// Only the create flow's blocks-row visibility poll runs — no guard
		// leg (exact or near) fires behind confirmNew.
		const guardQueries = calls.filter(
			(c) => c.method === "query" && statementKind(String(c.args)) === "guard",
		);
		expect(guardQueries).toHaveLength(0);
	});
});
