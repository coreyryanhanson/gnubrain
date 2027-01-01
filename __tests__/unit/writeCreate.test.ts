// writeCreate tests — guard-stop draft staging (stagedPath byte-equality,
// retry message, no staging for file bodies / non-guard stops) and the
// ID-addressed verified-create (plain title, explicit null parentID, the
// structured failure classifier's arms, and the post-commit wording) —
// executed through the registered kb_write tool via the shared harness.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	SiYuanApiError,
	SiYuanNetworkError,
	SiYuanTimeoutError,
} from "siyuan-kernel-primitives";
import { statementKind } from "siyuan-kernel-primitives/testing";
import {
	servedHash,
	type StubConfig,
	DEFAULT_CHILDREN,
	base,
	expectUnverified,
	setup,
	storedContentStub,
} from "./writeHarness.js";

const duplicateConfig: StubConfig = {
	exactRows: [
		{
			id: "d1",
			root_id: "d1",
			content: "Docker Networking",
			updated: "20260101120000",
		},
	],
};

describe("guard-stop staging", () => {
	it("inline body: stagedPath byte-equal, retry message names markdownFile", async () => {
		const { execute } = setup({ config: duplicateConfig });
		const r = await execute({ ...base, markdown: "the draft body" });
		const stagedPath = r.stagedPath as string;
		expect(stagedPath).toMatch(/draft-[0-9a-f]{16}\.md$/);
		expect(readFileSync(stagedPath, "utf8")).toBe("the draft body");
		expect(r.message).toContain(`markdownFile: '${stagedPath}'`);
	});

	it("markdownFile body: no staging", async () => {
		const dir = mkdtempSync(join(tmpdir(), "gnubrain-w-"));
		const path = join(dir, "body.md");
		writeFileSync(path, "file body", "utf8");
		try {
			const { execute } = setup({ config: duplicateConfig });
			const r = await execute({
				...base,
				markdown: undefined,
				markdownFile: path,
			});
			expect(r.status).toBe("duplicate");
			expect(r.stagedPath).toBeUndefined();
			expect(r.message).not.toContain("markdownFile: '");
		} finally {
			rmSync(dir, { recursive: true });
		}
	});

	it("vanished candidate mid-guard-stop: duplicate stop degrades, not errors", async () => {
		const { execute } = setup({
			config: {
				...duplicateConfig,
				// The kernel's real vanished-id refusal: HTTP 200, code -1.
				armWalkError: (arm) =>
					arm(
						new SiYuanApiError(
							200,
							-1,
							"block not found or its encrypted notebook is locked",
						),
					),
			},
		});
		const r = await execute({ ...base, markdown: "the draft body" });
		expect(r.status).toBe("duplicate");
		const rows = r.rows as Record<string, unknown>[];
		expect(rows).toHaveLength(1);
		expect(rows[0]!.docId).toBe("d1");
		// The vanished branch is named in the outline, not silently dropped:
		// the walk's incompleteness fact rides the render call, so the
		// served marker says the empty outline may be missing branches.
		expect(rows[0]!.outline).toBe(
			"\n… (outline incomplete: a container vanished or its notebook locked while reading — some branches may be missing)",
		);
	});

	it("candidate deleted between the walk and the excerpt read: the child-blocks body read degrades to an empty excerpt, the outline survives", async () => {
		// The candidate walk and the excerpt read (docBody) share the
		// getChildBlocks route, so the vanished-candidate race arms by call
		// ordinal: call 1 is the candidate walk (a flat doc — one call),
		// call 2 is the excerpt read.
		const { execute, calls } = setup({
			config: {
				...duplicateConfig,
				// The single candidate's walk must serve a real tree for the
				// outline leg — unseeded ids are childless by default.
				fallbackChildren: DEFAULT_CHILDREN,
				armChildErrorFrom: (arm) => arm(2, new SiYuanApiError(404)),
			},
		});
		const r = await execute({ ...base, markdown: "the draft body" });
		expect(r.status).toBe("duplicate");
		const rows = r.rows as Record<string, unknown>[];
		expect(rows).toHaveLength(1);
		expect(rows[0]!.docId).toBe("d1");
		// The walk (and the outline it seeds) succeeded — only the excerpt
		// read degraded to an empty body.
		expect(rows[0]!.outline).not.toBe("");
		expect(calls.filter((c) => c.method === "getChildBlocks")).toHaveLength(2);
	});

	/** Single-row duplicate stop over a doc with a heading and a paragraph —
	 * the served outline + blockIds rows the seeding legs ride. Per-doc seeds
	 * (childrenFor) so unseeded walk ids stay childless. */
	const stopChildren = [
		{ id: "h1", type: "h", subType: "h1", content: "Heading" },
		{ id: "p1", type: "p", subType: "", content: "served body" },
	];
	const seededStopConfig: StubConfig = {
		...duplicateConfig,
		childrenFor: { d1: stopChildren, "d-doc": stopChildren },
	};

	/** Scripted `WHERE id IN` content reads from a live map — the test
	 * mutates it after the stop to simulate a concurrent kernel-side edit. */
	function storedContentHarness(stored: Record<string, string>) {
		const harness = setup({
			config: {
				...seededStopConfig,
				blockRows: [{ id: "p1", content: "served body" }],
			},
		});
		storedContentStub(harness, stored);
		return harness;
	}

	it("duplicate stop seeds baselines for the served outline + blockIds rows", async () => {
		const harness = storedContentHarness({ p1: "served body" });
		const r = await harness.execute({ ...base, markdown: "the draft body" });
		expect(r.status).toBe("duplicate");
		const blockIds = r.blockIds as { blockId: string }[];
		expect(blockIds.map((b) => b.blockId)).toContain("p1");
		// The serve-time snapshot exists — the follow-up edit verifies against
		// what the agent saw, not against content read at edit time.
		expect(servedHash(harness.baselines, "h1")).toBeDefined();
		expect(servedHash(harness.baselines, "p1")).toBeDefined();
	});

	it("concurrent change after the duplicate stop → the follow-up edit refuses stale_content", async () => {
		const stored: Record<string, string> = { p1: "served body" };
		const harness = storedContentHarness(stored);
		const stop = await harness.execute({ ...base, markdown: "the draft body" });
		expect(stop.status).toBe("duplicate");
		// The user edits the block after the stop served it — the change
		// lands in the live tree the precondition re-reads (and in the
		// index's stored map, which lags behind it).
		stored.p1 = "concurrently rewritten";
		const treeP1 = harness.childrenFor["d-doc"]?.find(
			(r) => (r as { id?: string }).id === "p1",
		) as { content: string } | undefined;
		expect(treeP1).toBeDefined();
		treeP1!.content = "concurrently rewritten";
		const edit = await harness.execute({
			kb: "recipes",
			mode: "edit",
			docId: "d-doc",
			blockId: "p1",
			markdown: "overwrite",
		});
		expect(edit.status).toBe("refused");
		expect(edit.reason).toBe("stale_content");
		expect(edit.currentContent).toBe("concurrently rewritten");
		expect(
			harness.calls.filter((c) => c.method === "updateBlock"),
		).toHaveLength(0);
	});

	it("near-match stop stages inline drafts; candidates stay excerpt-only", async () => {
		const { execute } = setup({
			config: {
				nearRows: [
					{
						id: "d1",
						root_id: "d1",
						content: "docker networking",
						updated: "20260101120000",
					},
				],
			},
		});
		const r = await execute({ ...base, markdown: "the draft body" });
		expect(r.status).toBe("near_matches");
		expect(r.stagedPath).toMatch(/draft-[0-9a-f]{16}\.md$/);
		const candidates = r.candidates as { markdownPath?: string }[];
		expect(candidates[0]?.markdownPath).toBeUndefined();
	});

	it("non-guard stops stage nothing", async () => {
		const { execute } = setup();
		const r = await execute({ ...base });
		expect(r.status).toBe("ok");
		expect(r.stagedPath).toBeUndefined();
	});
});

describe("mode-target shape (create leg)", () => {
	it("stray mode-target params refuse before any kernel call", async () => {
		const { execute, calls } = setup();
		const r = await execute({ ...base, docId: "d1", headingId: "h1" });
		expect(r.status).toBe("refused");
		expect(r.message).toContain(
			"mode 'create' does not take: docId, headingId",
		);
		expect(calls).toHaveLength(0);
	});
});

describe("verified-create", () => {
	function mintOf(calls: { method: string; args: unknown }[]) {
		const call = calls.find((c) => c.method === "createDocByParent");
		expect(call).toBeDefined();
		return call!.args as {
			notebook: string;
			parentID: string | null;
			id: string;
			title: { format: "plain"; text: string };
			markdown: string;
		};
	}

	function rootEchoCalls(calls: { method: string; args: unknown }[]) {
		return calls.filter(
			(c) =>
				c.method === "query" && statementKind(String(c.args)) === "root-echo",
		);
	}

	type CreatedResponse = Awaited<
		ReturnType<ReturnType<typeof setup>["client"]["createDocByParent"]>
	>;

	function mutateCreated(
		harness: ReturnType<typeof setup>,
		mutate: (good: CreatedResponse) => CreatedResponse,
	) {
		const orig = harness.client.createDocByParent.bind(harness.client);
		harness.client.createDocByParent = async (params) =>
			mutate(await orig(params));
	}

	function structuredError(
		msg: string,
		data: {
			reason: string;
			commitState: "none" | "committed" | "unknown";
			id?: string;
			stage: string;
			completed: string[];
		},
	) {
		return new SiYuanApiError(200, -1, msg, data);
	}

	it("top-level create: trims the title, sends explicit null parentID and a minted id, echoes the response", async () => {
		const { execute, calls } = setup({
			config: { fallbackChildren: DEFAULT_CHILDREN },
		});
		const r = await execute({ ...base, topic: " Docker Networking " });
		expect(r.status).toBe("ok");
		const create = mintOf(calls);
		expect(create).toMatchObject({
			notebook: "nb-r",
			parentID: null,
			title: { format: "plain", text: "Docker Networking" },
			markdown: "some body",
		});
		expect(create.id).toMatch(/^\d{14}-[a-z0-9]{7}$/);
		// Echo carries docId, stored title, real hpath, fresh outline.
		expect(r.docId).toBe(create.id);
		expect(r.title).toBe("Docker Networking");
		expect(r.hpath).toBe("/Docker Networking");
		expect(r.outline).toContain("# Heading → h1");
	});

	it("nested create: parent addressed by ID, response displayPath echoed", async () => {
		const { execute, calls } = setup({
			config: {
				docRoots: { d1: { content: "Parent", hpath: "/Parent" } },
			},
		});
		const r = await execute({ ...base, topic: "Child", parentId: "d1" });
		expect(r.status).toBe("ok");
		expect(mintOf(calls).parentID).toBe("d1");
		expect(r.hpath).toBe("/Parent/Child");
	});

	it("blocks row absent through the poll window → index-unconfirmed carrying the confirmed docId", async () => {
		const { execute, calls } = setup({ config: { createdRows: [] } });
		const r = await execute({ ...base });
		expect(r.status).toBe("error");
		expect(r.message).toContain("SQL-index visibility is unconfirmed");
		expect(r.message).toContain("use docId");
		// The create itself is never retried after the mint.
		expect(calls.filter((c) => c.method === "createDocByParent")).toHaveLength(
			1,
		);
		expect(r.docId).toMatch(/^\d{14}-[a-z0-9]{7}$/);
		expect(r.title).toBe("Docker Networking");
		expect(r.hpath).toBe("/Docker Networking");
	});

	it("index lag: blocks row not queryable on the first read appears on a backoff re-read → ok", async () => {
		const { execute, client } = setup();
		const baseQuery = client.query.bind(client);
		let firstRead = true;
		client.query = async (stmt: string) => {
			if (statementKind(stmt) === "root-echo" && firstRead) {
				firstRead = false;
				return [];
			}
			return baseQuery(stmt);
		};
		const r = await execute({ ...base });
		expect(r.status).toBe("ok");
	});

	it.each([
		["parentUnavailable", /parentUnavailable.*re-address/],
		["planChanged", /planChanged.*retry/],
		["documentIDConflict", /documentIDConflict.*fresh ID/],
		["indexUnavailable", /indexUnavailable.*index is ready/],
	] as const)(
		"create-refused %s: wording, reason/stage payload, no index poll",
		async (reason, pattern) => {
			const { execute, calls } = setup({
				config: {
					onCreate: () => {
						throw structuredError("kernel msg", {
							reason,
							commitState: "none",
							stage: "validate",
							completed: [],
						});
					},
				},
			});
			const r = await execute({ ...base });
			expect(r.status).toBe("error");
			expect(r.message).toMatch(pattern);
			expect(r.reason).toBe(reason);
			expect(r.stage).toBe("validate");
			expect(rootEchoCalls(calls)).toHaveLength(0);
		},
	);

	it.each([
		["invalidTitle", "title has invalid characters"],
		["unsupportedTitleFormat", "unsupported title format"],
	] as const)(
		"create-refused %s: title constraints with the kernel message",
		async (reason, kernelMsg) => {
			const { execute } = setup({
				config: {
					onCreate: () => {
						throw structuredError(kernelMsg, {
							reason,
							commitState: "none",
							stage: "validate",
							completed: [],
						});
					},
				},
			});
			const r = await execute({ ...base });
			expect(r.status).toBe("error");
			expect(r.message).toContain(reason);
			expect(r.message).toContain(kernelMsg);
			expect(r.message).toContain("rephrase the title");
		},
	);

	it("create-refused writeFailed keeps the kernel message and states nothing was written", async () => {
		const { execute } = setup({
			config: {
				onCreate: () => {
					throw structuredError("source write failed: disk full", {
						reason: "writeFailed",
						commitState: "none",
						stage: "validate",
						completed: [],
					});
				},
			},
		});
		const r = await execute({ ...base });
		expect(r.status).toBe("error");
		expect(r.message).toBe(
			"create refused (writeFailed): source write failed: disk full — nothing was written",
		);
		expect(r.reason).toBe("writeFailed");
		expect(r.stage).toBe("validate");
	});

	it("an empty kernel message renders a fallback detail instead of a dangling clause", async () => {
		const { execute } = setup({
			config: {
				onCreate: () => {
					throw structuredError("", {
						reason: "invalidTitle",
						commitState: "none",
						stage: "validate",
						completed: [],
					});
				},
			},
		});
		const r = await execute({ ...base });
		expect(r.status).toBe("error");
		expect(r.message).toContain("the kernel reported no detail");
		expect(r.message).not.toContain("— —");
	});

	it("create-committed carries the kernel-confirmed docId and stage/completed, never re-creates", async () => {
		const { execute, calls } = setup({
			config: {
				onCreate: () => {
					throw structuredError("template render failed", {
						reason: "writeFailed",
						commitState: "committed",
						id: "d-kernel",
						stage: "source",
						completed: ["source"],
					});
				},
			},
		});
		const r = await execute({ ...base });
		expect(r.status).toBe("error");
		expect(r.message).toContain("do NOT re-create");
		expect(r.message).toContain("d-kernel");
		expect(r.message).toContain("template render failed");
		expect(r.docId).toBe("d-kernel");
		expect(r.reason).toBe("writeFailed");
		expect(r.stage).toBe("source");
		expect(r.completed).toEqual(["source"]);
		expect(rootEchoCalls(calls)).toHaveLength(0);
	});

	it("create-unknown carries the mintedId and stage/completed, never blind-retries", async () => {
		const { execute, calls } = setup({
			config: {
				onCreate: () => {
					throw structuredError("partial source write", {
						reason: "writeFailed",
						commitState: "unknown",
						stage: "source",
						completed: [],
					});
				},
			},
		});
		const r = await execute({ ...base });
		const mint = mintOf(calls);
		expect(r.status).toBe("error");
		expect(r.verificationFailed).toBe(true);
		expect(r.message).toContain("do NOT retry blindly");
		expect(r.message).toContain("partial source write");
		expect(r.message).toContain(mint.id);
		expect(r.mintedId).toBe(mint.id);
		expect(r.reason).toBe("writeFailed");
		expect(r.stage).toBe("source");
		expect(r.completed).toEqual([]);
		expect(rootEchoCalls(calls)).toHaveLength(0);
	});

	it.each(["committed", "unknown"] as const)(
		"malformed %s evidence renders fallback labels with raw null/empty evidence",
		async (commitState) => {
			const { execute } = setup({
				config: {
					onCreate: () => {
						throw new SiYuanApiError(200, -1, "template render failed", {
							reason: "unrecognized",
							commitState,
							id: "d-kernel",
							stage: 123,
							completed: "source",
						});
					},
				},
			});
			const r = await execute({ ...base });
			expect(r.status).toBe("error");
			expect(r.message).toContain("an unrecognized reason");
			expect(r.message).toContain("an unreported stage");
			expect(r.message).toContain("completed: none");
			expect(r.message).toContain("do NOT");
			expect(r.reason).toBeNull();
			expect(r.stage).toBeNull();
			expect(r.completed).toEqual([]);
		},
	);

	const mismatchCases: {
		name: string;
		mutate: (good: CreatedResponse) => CreatedResponse;
		field: string;
		actualId: string | null | undefined;
		contains: string[];
		missing: string[];
	}[] = [
		{
			name: "document.id mismatch reports both ids",
			mutate: (good) => ({
				...good,
				id: "d-other",
				document: { ...good.document, id: "d-other" },
			}),
			field: "document.id",
			actualId: "d-other",
			contains: ["check both ids", "d-other"],
			missing: [],
		},
		{
			name: "document.id missing keeps the minted docId",
			mutate: (good) => ({
				...good,
				document: { ...good.document, id: undefined as unknown as string },
			}),
			field: "document.id",
			actualId: null,
			contains: ["document.id is missing", "recover by docId"],
			missing: ["check both ids"],
		},
		{
			name: "data.id mismatch reports document.id matched",
			mutate: (good) => ({ ...good, id: "d-other" }),
			field: "data.id",
			actualId: "d-other",
			contains: ["document.id matched", "recover by docId"],
			missing: ["check both ids"],
		},
		{
			name: "shape failure words malformed, not id mismatch",
			mutate: (good) => ({
				...good,
				document: {
					...good.document,
					displayPath: undefined as unknown as string,
				},
			}),
			field: "displayPath",
			actualId: undefined,
			contains: ["malformed response", "recover by docId"],
			missing: ["does not match"],
		},
	];

	it.each(mismatchCases)(
		"document-mismatch: $name",
		async ({ mutate, field, actualId, contains, missing }) => {
			const harness = setup();
			mutateCreated(harness, mutate);
			const r = await harness.execute({ ...base });
			const mint = mintOf(harness.calls);
			expect(r.status).toBe("error");
			expect(r.message).toContain("do NOT re-create");
			expect(r.docId).toBe(mint.id);
			expect(r.field).toBe(field);
			expect(r.actualId).toBe(actualId);
			expect(r.message).toContain(mint.id);
			for (const text of contains) expect(r.message).toContain(text);
			for (const text of missing) expect(r.message).not.toContain(text);
		},
	);
});

// near-match enrichment: a genuine API miss on a candidate (vanished doc
// mid-scan) leaves an empty excerpt; auth/rate-limit/network errors rethrow
// for runKbCall's classification instead of being masked as a missing excerpt.
describe("near-match enrichment error handling", () => {
	const nearRow = {
		id: "d1",
		root_id: "d1",
		content: "docker networking",
		updated: "20260101120000",
	};

	it("SiYuanApiError on a candidate: row still shown with empty excerpt", async () => {
		const { execute } = setup({
			config: {
				nearRows: [nearRow],
				armWalkError: (arm) => arm(new SiYuanApiError(404)),
			},
		});
		const r = await execute({ ...base, markdown: "body" });
		expect(r.status).toBe("near_matches");
		const candidates = r.candidates as { firstParagraph?: string }[];
		expect(candidates).toHaveLength(1);
		expect(candidates[0]?.firstParagraph).toBe("");
	});

	it("SiYuanNetworkError on a candidate: propagates, classified as unreachable", async () => {
		const { execute } = setup({
			config: {
				nearRows: [nearRow],
				armWalkError: (arm) => arm(new SiYuanNetworkError()),
			},
		});
		const r = await execute({ ...base, markdown: "body" });
		expect(r.status).toBe("error");
		expect(r.message).toContain("unreachable");
	});
});

// A network drop after a successful mint must report verificationFailed,
// never "unreachable" — the doc exists and a blind retry would duplicate it.
describe("network drop after a landed create", () => {
	it("verification reads fail → verificationFailed with the confirmed docId", async () => {
		const harness = setup();
		const orig = harness.client.createDocByParent.bind(harness.client);
		harness.client.createDocByParent = async (params) => {
			harness.client.query = async () => {
				throw new SiYuanNetworkError();
			};
			return orig(params);
		};
		const r = await harness.execute({ ...base, topic: "Docker Networking" });
		expectUnverified(r);
		const mint = harness.calls.find((c) => c.method === "createDocByParent");
		expect(mint).toBeDefined();
		expect(r.docId).toBe((mint!.args as { id: string }).id);
	});
});

// A transport failure ON the create call itself: the kernel's response
// never arrived, so the mint may or may not exist — the outcome-unverified
// verdict, never the retry-inviting "unreachable". One transport case per
// wording site: classification is falsified down-repo in the primitives'
// failure suite.
describe("transport failure on the create call itself", () => {
	it("timeout on createDocByParent → outcome unverified carrying mintedId", async () => {
		const { execute, calls } = setup({
			config: {
				onCreate: () => {
					throw new SiYuanTimeoutError(30_000);
				},
			},
		});
		const r = await execute({ ...base, topic: "Docker Networking" });
		expectUnverified(r);
		expect(r.docId).toBeUndefined();
		const mint = calls.find((c) => c.method === "createDocByParent");
		expect(mint).toBeDefined();
		expect(r.mintedId).toBe((mint!.args as { id: string }).id);
		expect(r.message).toContain(
			`check mintedId '${String(r.mintedId)}' with kb_read or kb_query`,
		);
		expect(r.message).not.toContain("re-fetch the outline");
	});
});
