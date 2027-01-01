// writeVerdicts tests — the shared refusal sentences whose arms are
// defensive/unreachable through the tool flows (foreign-walk,
// anchor-absent, doc-row scoping) are pinned here at the wording seam.

import { describe, expect, it } from "vitest";
import {
	docNotInSourceMessage,
	foreignWalkMessage,
	insertAnchorAbsentMessage,
} from "../../writeVerdicts.js";
import { STALE_TARGET_GUIDANCE } from "../../envelope.js";

describe("writeVerdicts shared scoping sentences", () => {
	const doc = { title: "Docker Networking", rootId: "d-doc" };

	it("foreignWalkMessage names the role, claimed doc, and resolved root", () => {
		expect(foreignWalkMessage("pre-write", doc, "d-other")).toBe(
			`the pre-write walk is not doc 'Docker Networking' (d-doc) — it resolved to root 'd-other' — ${STALE_TARGET_GUIDANCE}`,
		);
	});

	it("insertAnchorAbsentMessage names the anchor and complete pre-write walk", () => {
		expect(insertAnchorAbsentMessage("a-gone", doc)).toBe(
			`the insert anchor 'a-gone' is not in the pre-write walk of doc 'Docker Networking' (d-doc) — ${STALE_TARGET_GUIDANCE}`,
		);
	});

	it("docNotInSourceMessage words source and destination doc scoping", () => {
		expect(docNotInSourceMessage("d-gone", "recipes")).toBe(
			`doc 'd-gone' is not a doc of KB 'recipes' — the blocks index names no row for it — ${STALE_TARGET_GUIDANCE}`,
		);
		expect(docNotInSourceMessage("d-gone", "recipes", "destination doc")).toBe(
			`destination doc 'd-gone' is not a doc of KB 'recipes' — the blocks index names no row for it — ${STALE_TARGET_GUIDANCE}`,
		);
	});
});
