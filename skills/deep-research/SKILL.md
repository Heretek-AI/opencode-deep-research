---
name: deep-research
description: Run a multi-phase adversarial deep web research workflow (Scope, parallel Search + deduped Fetch/Extract, 3-vote adversarial Verify, and cited Synthesize) via the deep_research tool.
---

# Deep Research Workflow

Use the `deep_research` tool whenever the user requests thorough, verified, multi-source web research rather than a quick single-search answer.

## When to Invoke `deep_research`

- Questions requiring synthesis across multiple independent sources, perspectives, or recent developments.
- Claims that must be fact-checked and adversarially tested against contradicting evidence.
- Comparative technical, architectural, market, medical, or policy investigations where source quality and citations matter.

Do **not** skip `deep_research` by manually running ad-hoc searches when `/deep-research` was invoked or deep verification was requested.

## Tool Parameters

Call `deep_research` with:

- `question` (required, string): Specific, self-contained research question.
- `depth` (optional): `"quick"` | `"standard"` (default) | `"exhaustive"`.
  - `"quick"`: 3 search angles, soft fetch budget of 6 sources (novel `high`-relevance URLs may still be admitted), up to 10 verified claims, 3 votes/claim (2 refutations kill).
  - `"standard"`: 5 search angles, soft fetch budget of 15 sources (novel `high`-relevance URLs may still be admitted), up to 25 verified claims, 3 votes/claim (2 refutations kill).
  - `"exhaustive"`: 6 search angles, soft fetch budget of 20 sources (novel `high`-relevance URLs may still be admitted), up to 35 verified claims, 3 votes/claim (2 refutations kill).
- `maxFetch` (optional integer, 1–50): Override the soft fetch budget; novel `high`-relevance URLs may still be admitted after the budget is exhausted.
- `maxVerifyClaims` (optional integer, 1–100): Override max ranked claims sent to adversarial verification.
- `votesPerClaim` (optional integer, 1–7): Override number of independent verifier votes per claim.
- `refutationsRequired` (optional integer, 1–7): Override refutations required to kill a claim (must be `<= votesPerClaim`).
- `concurrency` (optional integer, 1–20): Override concurrent ephemeral worker sessions (default `6`, or `OPENCODE_DEEP_RESEARCH_CONCURRENCY`).
- `workerModel` (optional `"providerID/modelId"`): Override model for Search, Fetch, and Verify worker sessions.
- `synthesisModel` (optional `"providerID/modelId"`): Override model for Scope and Synthesize reasoner sessions.
- `saveReport` (optional boolean, default `true`): Persist `REPORT.md`, `report.json`, and `meta.json` under `<XDG_DATA_HOME>/opencode/deep-research/runs/<runId>/`. Failures are reported under `## Saved Artifacts` with `Persisted: no`.
- `keepSessions` (optional boolean, default `false`): Keep ephemeral worker sessions instead of deleting them in `finally` (debugging only).

## Output Handling Rules

1. Present the synthesized Executive Summary, numbered Findings (with confidence levels, vote tallies, and source URLs), Caveats, Open Questions, Refuted Claims, and Unverified Claims (if any) faithfully from the `deep_research` tool output.
2. Never invent citations, fabricate vote counts, or promote refuted/unverified claims as confirmed findings.
3. If `deep_research` reports infrastructure errors (rate limits / API errors causing unverified panels) or raw-claim salvage (synthesis failure), surface that status explicitly and include the salvaged/unverified details returned by the tool.
4. When `saveReport` is enabled, inspect the `## Saved Artifacts` section returned by `deep_research`. If `Persisted:` is `yes`, include the persisted `REPORT.md` and run directory paths in your final response. If `Persisted:` is `no`, tell the user the report was not saved and surface the `Reason` and `Remediation`; never claim artifact paths exist or were written.
