import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { DEPTH_PRESETS, runDeepResearch, type DepthPresetName } from "./engine.ts"
import { renderMarkdownReport } from "./report.ts"
import {
  ALLOW_INSIDE_REPO_ENV,
  RunStoreError,
  saveResearchRun,
  type SavedResearchRun,
} from "./run-store.ts"
import { DEFAULT_CONCURRENCY, webText } from "./sanitize.ts"
import { strictInput, type ModelRef } from "./schemas.ts"
import {
  createOpenCodeWorkerRunner,
  parseModelRef,
  type PluginContextLike,
} from "./worker.ts"

export const OPENCODE_PLUGIN_PEER = "^2.6"
export const OPENCODE_TESTED_MAJOR = 2
export const OPENCODE_TESTED_MINOR = 6

const DEFAULT_SKILL_PATH = fileURLToPath(
  new URL("../../skills/deep-research/SKILL.md", import.meta.url),
)

export const DEEP_RESEARCH_INPUT_SCHEMA = {
  type: "object",
  properties: {
    question: {
      type: "string",
      minLength: 1,
      maxLength: 4000,
      description: "Research question to investigate.",
    },
    depth: {
      type: "string",
      enum: ["quick", "standard", "exhaustive"],
      description: "Research depth preset (default: standard).",
    },
    maxFetch: {
      type: "integer",
      minimum: 1,
      maximum: 50,
      description: "Max source fetch budget (default: 15).",
    },
    maxVerifyClaims: {
      type: "integer",
      minimum: 1,
      maximum: 100,
      description: "Max ranked claims to verify (default: 25).",
    },
    votesPerClaim: {
      type: "integer",
      minimum: 1,
      maximum: 7,
      description: "Adversarial verifier votes per claim (default: 3).",
    },
    refutationsRequired: {
      type: "integer",
      minimum: 1,
      maximum: 7,
      description: "Refutations needed to kill a claim (default: 2).",
    },
    concurrency: {
      type: "integer",
      minimum: 1,
      maximum: 20,
      description: "Max concurrent worker sessions (default: 6).",
    },
    workerModel: {
      type: "string",
      minLength: 1,
      maxLength: 200,
      description: "Optional provider/model override for Search/Fetch/Verify workers.",
    },
    synthesisModel: {
      type: "string",
      minLength: 1,
      maxLength: 200,
      description: "Optional provider/model override for Scope/Synthesize reasoners.",
    },
    saveReport: {
      type: "boolean",
      description:
        "Persist REPORT.md, report.json, and meta.json under XDG data dir (default: true). Persistence failures are reported under '## Saved Artifacts' with 'Persisted: no'.",
    },
    keepSessions: {
      type: "boolean",
      description:
        "Keep ephemeral worker sessions instead of deleting them in finally (default: false).",
    },
  },
  required: ["question"],
  additionalProperties: false,
} as const

export type DeepResearchToolInput = {
  question: string
  depth?: DepthPresetName
  maxFetch?: number
  maxVerifyClaims?: number
  votesPerClaim?: number
  refutationsRequired?: number
  concurrency?: number
  workerModel?: string
  synthesisModel?: string
  saveReport?: boolean
  keepSessions?: boolean
}

export type PluginSetupContext = PluginContextLike & {
  app?: {
    version?: unknown
    [key: string]: unknown
  }
  agent?: {
    transform: (
      fn: (editor: {
        update: (id: string, fn: (agent: Record<string, unknown>) => void) => void
        [key: string]: unknown
      }) => void | Promise<void>,
    ) => void | Promise<void>
  }
  skill?: {
    transform: (
      fn: (editor: {
        add: (skill: {
          id: string
          name: string
          description?: string
          path: string
          content: string
        }) => void
        [key: string]: unknown
      }) => void | Promise<void>,
    ) => void | Promise<void>
  }
  tool?: {
    transform: (
      fn: (editor: {
        namespace?: (ns: { name: string; description: string }) => void
        add: (tool: {
          name: string
          options?: Record<string, unknown>
          description: string
          input: unknown
          execute: (
            input: DeepResearchToolInput,
            context?: {
              sessionID?: string
              abort?: AbortSignal
              signal?: AbortSignal
              progress?: (metadata: Record<string, unknown>) => unknown
              [key: string]: unknown
            },
          ) => Promise<{ content: string }>
        }) => void
        [key: string]: unknown
      }) => void | Promise<void>,
    ) => void | Promise<void>
  }
  command?: {
    transform: (
      fn: (editor: {
        add: (command: {
          name: string
          description: string
          execute: (input: {
            sessionID: string
            prompt?: {
              text?: string
              skills?: Array<{ id: string; [key: string]: unknown }>
              [key: string]: unknown
            }
            delivery?: unknown
          }) => Promise<void>
        }) => void
        [key: string]: unknown
      }) => void | Promise<void>,
    ) => void | Promise<void>
  }
}

export function checkOpencodeVersion(version: unknown): {
  ok: boolean
  major?: number
  minor?: number
  warning?: string
} {
  const raw = typeof version === "string" ? version.trim() : ""
  const match = /^v?(\d+)\.(\d+)(?:\.\d+)?(?:[-+].*)?$/.exec(raw)
  if (!match) {
    return {
      ok: false,
      warning: `could not determine the OpenCode version (ctx.app.version=${JSON.stringify(version)}); this plugin is verified against ${OPENCODE_TESTED_MAJOR}.${OPENCODE_TESTED_MINOR}.x (peer ${OPENCODE_PLUGIN_PEER})`,
    }
  }
  const major = Number(match[1])
  const minor = Number(match[2])
  if (major !== OPENCODE_TESTED_MAJOR || minor !== OPENCODE_TESTED_MINOR) {
    return {
      ok: false,
      major,
      minor,
      warning: `OpenCode ${major}.${minor}.x is outside the verified pair ${OPENCODE_TESTED_MAJOR}.${OPENCODE_TESTED_MINOR}.x (peer ${OPENCODE_PLUGIN_PEER}); tool registration and plugin hooks may have changed`,
    }
  }
  return { ok: true, major, minor }
}

export function parseSkillMarkdown(raw: string): {
  name: string
  description?: string
  content: string
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(raw)
  if (!match) {
    const emptyBodyMatch = /^---\r?\n([\s\S]*?)\r?\n---\s*$/.exec(raw)
    if (!emptyBodyMatch) {
      return { name: "deep-research", content: raw.trim() }
    }
    return parseFrontmatterBlock(emptyBodyMatch[1], "")
  }
  return parseFrontmatterBlock(match[1], match[2].trim())
}

function parseFrontmatterBlock(
  frontmatter: string,
  content: string,
): { name: string; description?: string; content: string } {
  let name = "deep-research"
  let description: string | undefined

  for (const line of frontmatter.split(/\r?\n/)) {
    const colonIdx = line.indexOf(":")
    if (colonIdx <= 0) continue
    const key = line.slice(0, colonIdx).trim()
    let val = line.slice(colonIdx + 1).trim()
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1)
    }
    if (key === "name" && val) {
      name = val
    } else if (key === "description" && val) {
      description = val
    }
  }

  return {
    name,
    ...(description ? { description } : {}),
    content,
  }
}

export function loadSkillDefinition(skillPath = DEFAULT_SKILL_PATH): {
  id: "deep-research"
  name: string
  description?: string
  path: string
  content: string
} | null {
  try {
    const raw = readFileSync(skillPath, "utf8")
    const parsed = parseSkillMarkdown(raw)
    return {
      id: "deep-research",
      name: parsed.name,
      ...(parsed.description ? { description: parsed.description } : {}),
      path: skillPath,
      content: parsed.content,
    }
  } catch (err) {
    console.warn(
      `[opencode-deep-research] Could not load skill from ${skillPath}: ${err instanceof Error ? err.message : String(err)}`,
    )
    return null
  }
}

function resolveDefaultConcurrency(): number {
  const raw = process.env.OPENCODE_DEEP_RESEARCH_CONCURRENCY
  if (typeof raw !== "string" || !raw.trim()) return DEFAULT_CONCURRENCY
  const n = Number(raw.trim())
  if (!Number.isFinite(n)) return DEFAULT_CONCURRENCY
  return Math.min(20, Math.max(1, Math.trunc(n)))
}

function resolveDepth(raw: unknown): DepthPresetName {
  if (raw === "quick" || raw === "standard" || raw === "exhaustive") {
    return raw
  }
  return "standard"
}

export type SavedArtifactsOutcome =
  | { status: "saved"; saved: SavedResearchRun }
  | {
      status: "failed"
      reason: string
      remediation: string
      dataDir?: string
      repositoryRoot?: string
    }

function formatMarkdownLiteral(value: string): string {
  let start = 0
  while (start < value.length && value[start] === " ") start += 1
  let end = value.length
  while (end > start && value[end - 1] === " ") end -= 1

  const parts: string[] = []
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f || code === 0x2028 || code === 0x2029) {
      parts.push(`\\u${code.toString(16).padStart(4, "0")}`)
    } else if (ch === " " && (i < start || i >= end)) {
      parts.push("\\u0020")
    } else {
      parts.push(ch)
    }
  }
  const escaped = parts.join("")

  let longestBackticks = 0
  let run = 0
  for (let i = 0; i < escaped.length; i += 1) {
    if (escaped[i] === "`") {
      run += 1
      if (run > longestBackticks) longestBackticks = run
    } else {
      run = 0
    }
  }
  const fence = "`".repeat(longestBackticks + 1)
  const pad = escaped.startsWith("`") || escaped.endsWith("`") ? " " : ""
  return `${fence}${pad}${escaped}${pad}${fence}`
}

export function persistenceRemediation(err: unknown): string {
  if (err instanceof RunStoreError && err.code === "DATA_DIR_INSIDE_REPO") {
    const destination = err.repositoryRoot
      ? `an absolute path outside ${formatMarkdownLiteral(err.repositoryRoot)}`
      : "an absolute path outside the target repository"
    return `Set \`XDG_DATA_HOME\` to ${destination}, or set \`${ALLOW_INSIDE_REPO_ENV}=1\` to allow saving inside the repository.`
  }
  return "Set `XDG_DATA_HOME` to an absolute writable path without symlinked components (or unset it to use ~/.local/share), then retry."
}

export function renderSavedArtifactsSection(outcome: SavedArtifactsOutcome): string {
  const lines = ["## Saved Artifacts", ""]
  if (outcome.status === "saved") {
    const { saved } = outcome
    lines.push("- **Persisted:** yes")
    lines.push(`- **Run ID:** ${webText(saved.runId)}`)
    lines.push(`- **Run Directory:** ${formatMarkdownLiteral(saved.runDir)}`)
    lines.push(`- **Report Markdown:** ${formatMarkdownLiteral(saved.paths.reportMd)}`)
    lines.push(`- **Report JSON:** ${formatMarkdownLiteral(saved.paths.reportJson)}`)
    lines.push(`- **Metadata JSON:** ${formatMarkdownLiteral(saved.paths.metaJson)}`)
  } else {
    lines.push("- **Persisted:** no")
    lines.push(`- **Reason:** ${webText(outcome.reason)}`)
    if (outcome.dataDir) {
      lines.push(`- **Attempted Data Directory:** ${formatMarkdownLiteral(outcome.dataDir)}`)
    }
    if (outcome.repositoryRoot) {
      lines.push(`- **Repository Root:** ${formatMarkdownLiteral(outcome.repositoryRoot)}`)
    }
    lines.push(`- **Remediation:** ${outcome.remediation}`)
  }
  return `${lines.join("\n")}\n`
}

export default {
  id: "opencode-deep-research",
  async setup(ctx: PluginSetupContext): Promise<void> {
    const disabled = String(process.env.OPENCODE_DEEP_RESEARCH_DISABLED ?? "")
      .trim()
      .toLowerCase()
    if (disabled === "1" || disabled === "true") return

    const versionCheck = checkOpencodeVersion(ctx?.app?.version)
    if (!versionCheck.ok) {
      console.warn(`[opencode-deep-research] ${versionCheck.warning}`)
    }

    if (typeof ctx?.agent?.transform === "function") {
      await ctx.agent.transform((editor) => {
        editor.update("deep-research/worker", (agent) => {
          agent.name = "Deep Research Worker"
          agent.description =
            "Least-privilege web research worker (websearch and webfetch only)."
          agent.mode = "subagent"
          agent.hidden = true
          agent.permissions = [
            { action: "*", resource: "*", effect: "deny" },
            { action: "websearch", resource: "*", effect: "allow" },
            { action: "webfetch", resource: "*", effect: "allow" },
          ]
        })
        editor.update("deep-research/reasoner", (agent) => {
          agent.name = "Deep Research Reasoner"
          agent.description =
            "Zero-tool reasoning subagent for research scoping and synthesis."
          agent.mode = "subagent"
          agent.hidden = true
          agent.permissions = [{ action: "*", resource: "*", effect: "deny" }]
        })
      })
    }

    if (typeof ctx?.skill?.transform === "function") {
      await ctx.skill.transform((editor) => {
        const skill = loadSkillDefinition()
        if (skill) {
          editor.add(skill)
        }
      })
    }

    if (typeof ctx?.tool?.transform === "function") {
      await ctx.tool.transform((editor) => {
        if (typeof editor?.namespace === "function") {
          editor.namespace({
            name: "deep-research",
            description: "Multi-phase adversarial deep web research workflow.",
          })
        }

        editor.add({
          name: "deep_research",
          options: { codemode: { pinned: true } },
          description:
            "Run a 5-phase adversarial deep web research workflow (Scope -> streaming Search/Fetch/Extract -> Rank & 3-Vote Verify -> Synthesize) with optional XDG report persistence and explicit artifact status.",
          input: strictInput(DEEP_RESEARCH_INPUT_SCHEMA),
          execute: async (input, context) => {
            const question =
              typeof input?.question === "string" ? input.question.trim() : ""
            if (!question) {
              return { content: "Error: No research question provided." }
            }

            const depth = resolveDepth(input?.depth)
            const preset = DEPTH_PRESETS[depth]
            const effectiveMaxFetch =
              typeof input?.maxFetch === "number" ? input.maxFetch : preset.maxFetch
            const effectiveMaxVerifyClaims =
              typeof input?.maxVerifyClaims === "number"
                ? input.maxVerifyClaims
                : preset.maxVerifyClaims
            const effectiveVotesPerClaim =
              typeof input?.votesPerClaim === "number"
                ? input.votesPerClaim
                : preset.votesPerClaim
            const effectiveRefutationsRequired =
              typeof input?.refutationsRequired === "number"
                ? input.refutationsRequired
                : preset.refutationsRequired
            const effectiveConcurrency =
              typeof input?.concurrency === "number"
                ? Math.min(20, Math.max(1, Math.trunc(input.concurrency)))
                : resolveDefaultConcurrency()

            if (effectiveRefutationsRequired > effectiveVotesPerClaim) {
              return {
                content: `Error: Invalid configuration: refutationsRequired (${effectiveRefutationsRequired}) cannot exceed votesPerClaim (${effectiveVotesPerClaim}).`,
              }
            }

            let parsedWorkerModel: ModelRef | undefined
            let parsedSynthesisModel: ModelRef | undefined
            try {
              parsedWorkerModel = parseModelRef(input?.workerModel)
              parsedSynthesisModel = parseModelRef(input?.synthesisModel)
            } catch (err) {
              return {
                content: `Error: ${err instanceof Error ? err.message : String(err)}`,
              }
            }

            const runAgent = createOpenCodeWorkerRunner(ctx, {
              callerSessionID:
                typeof context?.sessionID === "string" ? context.sessionID : undefined,
              workerModel: parsedWorkerModel,
              synthesisModel: parsedSynthesisModel,
              keepSessions: input?.keepSessions === true,
            })

            const emitProgress = (payload: Record<string, unknown>): void => {
              if (typeof context?.progress === "function") {
                try {
                  Promise.resolve(context.progress(payload)).catch(() => {})
                } catch {
                  // Never abort research because of a progress listener error.
                }
              }
            }

            const result = await runDeepResearch(runAgent, {
              question,
              depth,
              maxFetch: effectiveMaxFetch,
              maxVerifyClaims: effectiveMaxVerifyClaims,
              votesPerClaim: effectiveVotesPerClaim,
              refutationsRequired: effectiveRefutationsRequired,
              concurrency: effectiveConcurrency,
              workerModel: parsedWorkerModel,
              synthesisModel: parsedSynthesisModel,
              signal: context?.abort ?? context?.signal,
              onPhase: (phase, message, meta) => {
                emitProgress({ phase, message, ...(meta ?? {}) })
              },
              onLog: (message, meta) => {
                emitProgress({ phase: "Log", message, ...(meta ?? {}) })
              },
            })

            if ("error" in result) {
              return { content: `Error: ${webText(result.error)}` }
            }

            const markdown = renderMarkdownReport(result, {
              depth,
              durationMs: result.stats.durationMs,
            })

            if (input?.saveReport === false) {
              return { content: markdown }
            }

            let artifactsSection: string
            try {
              const saved = saveResearchRun({
                result,
                markdown,
                meta: {
                  question: result.question,
                  createdAt: new Date().toISOString(),
                  depth,
                  config: {
                    targetAngles: preset.targetAngles,
                    maxFetch: effectiveMaxFetch,
                    maxVerifyClaims: effectiveMaxVerifyClaims,
                    votesPerClaim: effectiveVotesPerClaim,
                    refutationsRequired: effectiveRefutationsRequired,
                    concurrency: effectiveConcurrency,
                  },
                  stats: result.stats,
                  durationMs: result.stats.durationMs,
                },
                rootDir:
                  typeof ctx?.location?.directory === "string"
                    ? ctx.location.directory
                    : undefined,
              })
              artifactsSection = renderSavedArtifactsSection({ status: "saved", saved })
            } catch (err) {
              const reason = err instanceof Error ? err.message : String(err)
              artifactsSection = renderSavedArtifactsSection({
                status: "failed",
                reason,
                remediation: persistenceRemediation(err),
                dataDir: err instanceof RunStoreError ? err.dataDir : undefined,
                repositoryRoot: err instanceof RunStoreError ? err.repositoryRoot : undefined,
              })
            }

            return { content: `${markdown}\n${artifactsSection}` }
          },
        })
      })
    }

    if (typeof ctx?.command?.transform === "function") {
      await ctx.command.transform((editor) => {
        editor.add({
          name: "deep-research",
          description:
            "Run multi-phase adversarial deep web research on a question using the deep_research tool.",
          execute: async ({ sessionID, prompt, delivery }) => {
            const args = typeof prompt?.text === "string" ? prompt.text.trim() : ""
            const existingSkills = Array.isArray(prompt?.skills) ? prompt.skills : []
            const hasSkill = existingSkills.some(
              (skill) => skill && typeof skill === "object" && skill.id === "deep-research",
            )
            const skills = hasSkill
              ? existingSkills
              : [...existingSkills, { id: "deep-research" }]
            const text = args
              ? `Run the \`deep_research\` tool immediately with \`question: ${JSON.stringify(args)}\` (do not substitute ad-hoc web searches) and present the resulting report and artifact paths.`
              : "Ask the user what research question they would like to investigate before invoking `deep_research`."
            await ctx.session.prompt({
              ...prompt,
              sessionID,
              delivery,
              text,
              skills,
            })
          },
        })
      })
    }
  },
}
