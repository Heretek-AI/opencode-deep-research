# @heretek-ai/opencode-deep-research

Multi-phase adversarial deep web research workflow plugin for **OpenCode v2 (`v2.6.7+`)**.

Ported from Claude Code `2.1.352`'s built-in `deep-research` workflow as a zero-runtime-dependency, erasable-TypeScript ESM package. It decomposes a research question into complementary search angles, streams deduplicated web searches into source fetches/claim extraction, runs an adversarial 3-vote verification panel per claim, and synthesizes a cited report persisted safely under your XDG data directory.

## Features

- **5-phase streaming workflow**:
  1. **Scope** (`deep-research/reasoner`): decomposes the question into 3–6 complementary search angles.
  2. **Search -> Dedup/Budget -> Fetch & Extract** (`deep-research/worker`): runs searches in parallel and streams admitted URLs immediately into source fetching and falsifiable claim extraction without a barrier between angles. Cross-angle `normURL` deduplication strips `www.`, trailing `/`, and tracking parameters (`utm_*`, `gclid`, `fbclid`, `msclkid`) while letting novel `high`-relevance results bypass an exhausted fetch budget.
  3. **Rank & Adversarial Verify** (`deep-research/worker`): ranks claims by importance (`central > supporting > tangential`) and source quality (`primary > secondary > blog > forum > unreliable`), then runs independent skeptical verifier votes (`3` votes per claim, `2` refutations kill by default) with tri-state classification (`confirmed`, `refuted`, `unverified`).
  4. **Synthesize** (`deep-research/reasoner`): merges semantic duplicates into structured findings with confidence ratings, caveats, and open questions — falling back to raw-claim salvage if synthesis fails.
- **Least-privilege sandboxing**:
  - `deep-research/worker`: `mode: "subagent"`, `hidden: true`, denies `*`, allows only `websearch` and `webfetch` (and narrows each ephemeral session's `permissions` override to the exact phase tool).
  - `deep-research/reasoner`: `mode: "subagent"`, `hidden: true`, denies `*` (zero tools).
  - Ephemeral worker sessions are created without `parentID`, inherit your active caller session model (unless overridden), support cooperative `AbortSignal` interruption, and are deleted in `finally` unless `keepSessions: true`.
- **Zero runtime dependencies**: `"dependencies": {}` in `package.json`; `@opencode/plugin` (`^2.6`) is an optional peer dependency never imported at runtime.

## Installation

### From npm

```sh
opencode plugin add @heretek-ai/opencode-deep-research
```

### From GitHub

```sh
opencode plugin add github:Heretek-AI/opencode-deep-research
```

### Local Development / Manual `opencode.json`

Add the package name or local checkout path to `plugins` in `opencode.json`:

```json
{
  "plugins": ["@heretek-ai/opencode-deep-research"]
}
```

Verify the plugin and subagents load cleanly:

```sh
opencode plugin list
opencode debug agents
```

You should see `opencode-deep-research` in `opencode plugin list` and both `deep-research/worker` and `deep-research/reasoner` in `opencode debug agents`.

## Usage

### `/deep-research` Slash Command

Run `/deep-research` in an OpenCode session:

```text
/deep-research What are the tradeoffs between Raft and Paxos in modern distributed databases?
```

If invoked with arguments, the active session immediately invokes `deep_research` and presents the synthesized report and saved artifact paths. If invoked without arguments, it asks for the research question first.

### `deep_research` Tool

The plugin registers the `deep-research` namespace, the `deep-research` skill (`skills/deep-research/SKILL.md`), and the top-level pinned tool `deep_research` (validated with strict Standard Schema input checks).

#### Parameters

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `question` | `string` (1–4000 chars) | **required** | Research question to investigate. |
| `depth` | `"quick" \| "standard" \| "exhaustive"` | `"standard"` | Preset controlling angles, fetch budget, verification cap, and vote count. |
| `maxFetch` | `integer` (1–50) | Preset (`15`) | Override maximum fetched sources (`high`-relevance novel URLs still bypass exhaustion). |
| `maxVerifyClaims` | `integer` (1–100) | Preset (`25`) | Override maximum ranked claims sent to adversarial verification. |
| `votesPerClaim` | `integer` (1–7) | Preset (`3`) | Override independent adversarial verifier votes per claim. |
| `refutationsRequired` | `integer` (1–7) | Preset (`2`) | Override refutations needed to kill a claim (must be `<= votesPerClaim`). |
| `concurrency` | `integer` (1–20) | `6` | Override max concurrent ephemeral worker sessions (`OPENCODE_DEEP_RESEARCH_CONCURRENCY` fallback). |
| `workerModel` | `string` (`providerID/modelId`) | Caller model | Override model for `Search`, `Fetch`, and `Verify` workers. |
| `synthesisModel` | `string` (`providerID/modelId`) | Caller model | Override model for `Scope` and `Synthesize` reasoners. |
| `saveReport` | `boolean` | `true` | Persist `REPORT.md`, `report.json`, and `meta.json` to the XDG run store. Failures are reported under `## Saved Artifacts` with `Persisted: no` and remediation guidance. |
| `keepSessions` | `boolean` | `false` | Keep ephemeral worker sessions after completion instead of deleting them in `finally`. |

#### Depth Presets

| Preset | `targetAngles` | `maxFetch` | `maxVerifyClaims` | `votesPerClaim` | `refutationsRequired` |
| --- | --- | --- | --- | --- | --- |
| `quick` | `3` | `6` | `10` | `3` | `2` |
| `standard` | `5` | `15` | `25` | `3` | `2` |
| `exhaustive` | `6` | `20` | `35` | `3` | `2` |

## Security Model & Input/Output Hardening

- **Least-privilege subagents**: Agent definitions replace default permissions with explicit deny-all (`*`) rules; `deep-research/worker` allows only `websearch` and `webfetch`, and each worker session receives a per-phase `permissions` override restricting it strictly to the tool needed for that phase (`[]` for `Scope`/`Synthesize`, `["websearch"]` for `Search`/`Verify`, `["webfetch"]` for `Fetch`).
- **Prompt-injection & terminal-spoofing defenses**: Untrusted web URLs, titles, quotes, and snippets are sanitized (`webText`, `stripLabelChars`, `quotedLabel`, `STRICT_HOST` bare-host verification, `WEB_NOTE` data framing) to strip control/ANSI/bidi/zero-width/line-separator characters and prevent Markdown header forgery or IDN homograph spoofing.
- **URL smuggling defense**: `normURL` and `formatSourceLabel` reject WHATWG backslash and multi-`@` userinfo host-confusion patterns.
- **Strict JSON Schema validation**: Worker outputs are extracted and validated against zero-dependency JSON Schema definitions with at most one automatic repair turn per worker (skipping repair immediately on provider/API `msg.error`).

## XDG Artifact Persistence

When `saveReport` is enabled (the default), each completed run is written atomically under:

```text
<XDG_DATA_HOME>/opencode/deep-research/runs/<runId>/
  REPORT.md     # Rendered Markdown report with sanitized links and tables
  report.json   # Structured DeepResearchOutput payload
  meta.json     # Run metadata (question, createdAt, depth, config, stats, durationMs)
```

- If `XDG_DATA_HOME` is unset, it defaults to `~/.local/share` (`join(homedir(), ".local", "share")`). Relative `XDG_DATA_HOME` values are rejected.
- **Repository guard:** persistence is refused when the resolved run store would be inside the session's detected Git repository. The plugin walks up from the session directory looking for a `.git` file or directory (covering worktrees and submodules). Non-repository session directories, such as a `$HOME` without a `.git` entry, are not treated as repositories, so the default XDG location still works.
- **Artifact status:** every tool result that attempts persistence ends with a `## Saved Artifacts` section. Success includes `- **Persisted:** yes` plus the run ID and paths. Refusal includes `- **Persisted:** no`, the sanitized `Reason`, `Attempted Data Directory` and `Repository Root` when known, and `Remediation`. `saveReport: false` returns the report without a `## Saved Artifacts` section.
- **Opt-in override:** set `OPENCODE_DEEP_RESEARCH_ALLOW_INSIDE_REPO=1` (or `true`) to allow saving inside the detected repository; all other run-store protections (symlink, hardlink, containment, and mode checks) still apply.
- Directory creation walks component-by-component with `lstatSync` (no symlinks), `realpathSync.native` containment verification, `0o700` directory modes, `O_NOFOLLOW` + `fstatSync` + `0o600` temp file creation, and atomic rename.

## Environment Variables

- `OPENCODE_DEEP_RESEARCH_DISABLED`: Set to `1` or `true` to disable plugin setup completely (no agents, skills, tools, or commands registered).
- `OPENCODE_DEEP_RESEARCH_CONCURRENCY`: Default worker concurrency. Finite numeric values are truncated and clamped to `1`–`20`; unset, empty, or non-finite values fall back to `6`. Used when `concurrency` is not passed in tool input.
- `OPENCODE_DEEP_RESEARCH_ALLOW_INSIDE_REPO`: Set to `1` or `true` to bypass only the repository containment refusal in the XDG run store. Symlink, hardlink, path-containment, and file-mode protections remain enforced.

## Requirements & Testing

- **Runtime (`engines.node >= 20`)**: `package.json` declares `"engines": { "node": ">=20" }` for the OpenCode/Bun plugin host (`OpenCode v2.6.7+`, optional peer `@opencode/plugin: ^2.6`).
- **Running `npm test` directly on `.ts` sources**: `npm test` executes `node --test tests/*.test.mjs`, which imports the erasable TypeScript `.ts` modules directly and therefore requires **Node `>= 22.6`** (with `--experimental-strip-types`) or **Node `>= 23.6`** (unflagged native type-stripping).

Run the full test suite:

```sh
npm test
```

## License

MIT
