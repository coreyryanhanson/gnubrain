// Tool-surface title policy — the cheap zero-kernel preflight enforced
// before the grant dialog: trimmed-empty and `/` (stored verbatim and
// ambiguous in the display path). The kernel owns every other title rule
// (`.`/`..`, >512 runes, control characters, normalization, format —
// `invalidTitle`/`unsupportedTitleFormat`; it never truncates or strips),
// so residual refusals surface through the `create-refused` arm in
// writeCreate with the kernel's message. The guard SQL and full kernel
// facts stay down-repo — see AGENTS.md "Title policy".

/** Tool-policy rejection kinds — the preflight's own vocabulary, worded
 * once so the preflight and the flow's `mint-title` verdict arm share the
 * empty sentence by construction. */
type TitlePolicyProblem = { kind: "empty" } | { kind: "slash"; title: string };

function titlePolicyProblem(title: string): TitlePolicyProblem | undefined {
	if (title === "") return { kind: "empty" };
	if (title.includes("/")) return { kind: "slash", title };
	return undefined;
}

/** The tool-surface preflight: trims, then refuses the tool-policy
 * violations with zero kernel calls. The kernel owns every other title
 * rule (residual `invalidTitle`/`unsupportedTitleFormat` refusals cost
 * one zero-mutation round trip). */
export function validateTitlePreflight(
	raw: string,
): { ok: true; title: string } | { ok: false; message: string } {
	const title = raw.trim();
	const problem = titlePolicyProblem(title);
	if (problem === undefined) return { ok: true, title };
	return { ok: false, message: titlePolicyMessage(problem) };
}

/** Agent-facing wording over the tool-policy `TitlePolicyProblem` (shared
 * by the preflight and writeCreate's `mint-title` verdict arm). */
export function titlePolicyMessage(problem: TitlePolicyProblem): string {
	switch (problem.kind) {
		case "empty":
			return "title is empty after trim — supply a non-empty title";
		case "slash":
			return `title '${problem.title}' contains '/' — tool policy: the kernel stores '/' verbatim and the display path becomes ambiguous; rephrase the title without '/'`;
	}
	problem satisfies never;
	return `unsupported title problem: ${JSON.stringify(problem)}`;
}
