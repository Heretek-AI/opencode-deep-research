import {
  createAbortError,
  createSemaphore,
  runParallel,
  runStreamingPipeline,
} from "./pipeline.ts"
import {
  buildFetchPrompt,
  buildScopePrompt,
  buildSearchPrompt,
  buildSynthesizePrompt,
  buildVerifyPrompt,
} from "./prompts.ts"
import {
  DEFAULT_CONCURRENCY,
  MAX_FETCH,
  MAX_VERIFY_CLAIMS,
  REFUTATIONS_REQUIRED,
  TARGET_ANGLES,
  VOTES_PER_CLAIM,
  formatSourceLabel,
} from "./sanitize.ts"
import {
  EXTRACT_SCHEMA,
  REPORT_SCHEMA,
  SCOPE_SCHEMA,
  SEARCH_SCHEMA,
  VERDICT_SCHEMA,
} from "./schemas.ts"
import type {
  DeepResearchOutput,
  DeepResearchResult,
  ExtractResult,
  ExtractedClaim,
  ModelRef,
  ReportResult,
  ResearchStats,
  ScopeAngle,
  ScopeResult,
  SearchResult,
  SearchResultItem,
  SourceRecord,
  VerdictResult,
  VotedClaim,
} from "./schemas.ts"
import { UrlDedupBudget } from "./pipeline.ts"
import type { AgentRunOptions, AgentRunner } from "./worker.ts"

export type DepthPresetName = "quick" | "standard" | "exhaustive"

export const DEPTH_PRESETS: Record<
  DepthPresetName,
  {
    targetAngles: number
    maxFetch: number
    maxVerifyClaims: number
    votesPerClaim: number
    refutationsRequired: number
  }
> = {
  quick: {
    targetAngles: 3,
    maxFetch: 6,
    maxVerifyClaims: 10,
    votesPerClaim: VOTES_PER_CLAIM,
    refutationsRequired: REFUTATIONS_REQUIRED,
  },
  standard: {
    targetAngles: TARGET_ANGLES,
    maxFetch: MAX_FETCH,
    maxVerifyClaims: MAX_VERIFY_CLAIMS,
    votesPerClaim: VOTES_PER_CLAIM,
    refutationsRequired: REFUTATIONS_REQUIRED,
  },
  exhaustive: {
    targetAngles: 6,
    maxFetch: 20,
    maxVerifyClaims: 35,
    votesPerClaim: VOTES_PER_CLAIM,
    refutationsRequired: REFUTATIONS_REQUIRED,
  },
}

export type DeepResearchRunOptions = {
  question: string
  depth?: DepthPresetName
  maxFetch?: number
  maxVerifyClaims?: number
  votesPerClaim?: number
  refutationsRequired?: number
  concurrency?: number
  workerModel?: string | ModelRef
  synthesisModel?: string | ModelRef
  signal?: AbortSignal
  onPhase?: (
    phase: string,
    message: string,
    meta?: Record<string, unknown>,
  ) => void | Promise<void>
  onLog?: (message: string, meta?: Record<string, unknown>) => void | Promise<void>
}

const IMP_RANK: Record<ExtractedClaim["importance"], number> = {
  central: 0,
  supporting: 1,
  tangential: 2,
}

const QUAL_RANK: Record<ExtractResult["sourceQuality"], number> = {
  primary: 0,
  secondary: 1,
  blog: 2,
  forum: 3,
  unreliable: 4,
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError"
}

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError(signal.reason)
  }
}

function parseModelRefInput(raw?: string | ModelRef): ModelRef | undefined {
  if (raw === undefined) return undefined
  if (typeof raw === "string") {
    const trimmed = raw.trim()
    const slash = trimmed.indexOf("/")
    if (slash <= 0 || slash === trimmed.length - 1) {
      throw new Error(`Invalid model reference "${raw}". Expected "providerID/modelId".`)
    }
    const providerID = trimmed.slice(0, slash).trim()
    const id = trimmed.slice(slash + 1).trim()
    if (!providerID || !id) {
      throw new Error(`Invalid model reference "${raw}". Expected "providerID/modelId".`)
    }
    return { providerID, id }
  }
  if (typeof raw === "object" && raw !== null) {
    const providerID = typeof raw.providerID === "string" ? raw.providerID.trim() : ""
    const id = typeof raw.id === "string" ? raw.id.trim() : ""
    if (!providerID || !id) {
      throw new Error(`Invalid model reference object. Expected non-empty "providerID" and "id".`)
    }
    if (raw.variant !== undefined && typeof raw.variant !== "string") {
      throw new Error(`Invalid model reference variant. Expected string.`)
    }
    return {
      providerID,
      id,
      ...(raw.variant !== undefined ? { variant: raw.variant } : {}),
    }
  }
  throw new Error(`Invalid model reference. Expected "providerID/modelId".`)
}

function resolvePositiveInt(value: number | undefined, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.max(1, Math.trunc(value))
  }
  return fallback
}

function resolveConcurrency(explicit?: number): number {
  if (typeof explicit === "number" && Number.isFinite(explicit)) {
    return Math.min(20, Math.max(1, Math.trunc(explicit)))
  }
  const envVal = process.env.OPENCODE_DEEP_RESEARCH_CONCURRENCY
  if (typeof envVal === "string" && envVal.trim().length > 0) {
    const parsed = Number(envVal.trim())
    if (Number.isFinite(parsed)) {
      return Math.min(20, Math.max(1, Math.trunc(parsed)))
    }
  }
  return DEFAULT_CONCURRENCY
}

function buildStats(fields: ResearchStats): ResearchStats {
  return {
    angles: fields.angles,
    sourcesFetched: fields.sourcesFetched,
    claimsExtracted: fields.claimsExtracted,
    claimsVerified: fields.claimsVerified,
    confirmed: fields.confirmed,
    killed: fields.killed,
    unverified: fields.unverified,
    afterSynthesis: fields.afterSynthesis,
    urlDupes: fields.urlDupes,
    budgetDropped: fields.budgetDropped,
    agentCalls: fields.agentCalls,
    durationMs: fields.durationMs,
  }
}

export async function runDeepResearch(
  runAgent: AgentRunner,
  options: DeepResearchRunOptions,
): Promise<DeepResearchResult> {
  const startMs = Date.now()
  const signal = options.signal

  checkAborted(signal)

  const question = typeof options.question === "string" ? options.question.trim() : ""
  if (!question) {
    return { error: "No research question provided." }
  }

  const depthName = options.depth ?? "standard"
  if (!(depthName in DEPTH_PRESETS)) {
    return { error: `Invalid depth preset "${String(depthName)}". Expected "quick", "standard", or "exhaustive".` }
  }

  const preset = DEPTH_PRESETS[depthName]
  const targetAngles = preset.targetAngles
  const maxFetch = resolvePositiveInt(options.maxFetch, preset.maxFetch)
  const maxVerifyClaims = resolvePositiveInt(options.maxVerifyClaims, preset.maxVerifyClaims)
  const votesPerClaim = resolvePositiveInt(options.votesPerClaim, preset.votesPerClaim)
  const refutationsRequired = resolvePositiveInt(
    options.refutationsRequired,
    preset.refutationsRequired,
  )

  if (refutationsRequired > votesPerClaim) {
    return {
      error: `Invalid configuration: refutationsRequired (${refutationsRequired}) cannot exceed votesPerClaim (${votesPerClaim}).`,
    }
  }

  let parsedWorkerModel: ModelRef | undefined
  let parsedSynthesisModel: ModelRef | undefined
  try {
    parsedWorkerModel = parseModelRefInput(options.workerModel)
    parsedSynthesisModel = parseModelRefInput(options.synthesisModel)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return {
      error: `Invalid model reference (${msg}). Expected 'providerID/modelId'.`,
    }
  }

  const concurrency = resolveConcurrency(options.concurrency)
  let agentCalls = 0
  let capturedAbort: Error | undefined

  const emitPhase = async (
    phase: string,
    message: string,
    meta?: Record<string, unknown>,
  ): Promise<void> => {
    if (options.onPhase) {
      await options.onPhase(phase, message, meta)
    }
  }

  const emitLog = async (message: string, meta?: Record<string, unknown>): Promise<void> => {
    if (options.onLog) {
      await options.onLog(message, meta)
    }
  }

  const callAgentRaw = async <T>(
    prompt: string,
    agentOptions: Omit<AgentRunOptions<T>, "signal">,
  ): Promise<T | null> => {
    checkAborted(signal)
    agentCalls++
    try {
      const result = await runAgent<T>(prompt, { ...agentOptions, signal })
      checkAborted(signal)
      return result
    } catch (err) {
      if (isAbortError(err)) {
        capturedAbort ??= err as Error
        throw err
      }
      if (signal?.aborted) {
        const abortErr = createAbortError(signal.reason)
        capturedAbort ??= abortErr
        throw abortErr
      }
      throw err
    }
  }

  const callAgentSafe = async <T>(
    prompt: string,
    agentOptions: Omit<AgentRunOptions<T>, "signal">,
  ): Promise<T | null> => {
    try {
      return await callAgentRaw<T>(prompt, agentOptions)
    } catch (err) {
      if (isAbortError(err)) throw err
      return null
    }
  }

  // Phase 0: Scope
  await emitPhase("Scope", "Decomposing research question into search angles.", {
    targetAngles,
    depth: depthName,
  })
  const scope = await callAgentSafe<ScopeResult>(buildScopePrompt(question, targetAngles), {
    label: "Scope",
    phase: "Scope",
    schemaName: "SCOPE_SCHEMA",
    schema: SCOPE_SCHEMA,
    allowedTools: [],
    model: parsedSynthesisModel,
  })

  if (capturedAbort) throw capturedAbort
  checkAborted(signal)

  if (!scope || !Array.isArray(scope.angles) || scope.angles.length === 0) {
    return {
      error: "Scope agent returned no result — cannot decompose the research question.",
    }
  }

  const angles = scope.angles
  await emitLog(`Scoped ${angles.length} search angle(s).`, { angles: angles.length })

  // Phase 1 + 2: Streaming Search -> UrlDedupBudget -> Fetch & Extract
  await emitPhase("Search", `Searching ${angles.length} angle(s) and streaming source fetches.`, {
    angles: angles.length,
    maxFetch,
    concurrency,
  })

  const budget = new UrlDedupBudget(maxFetch)
  type FetchedItem = { source: SourceRecord; claims: ExtractedClaim[] } | null
  type Stage1Out = { angle: ScopeAngle; admitted: SearchResultItem[] }

  const fetchPhaseNotified = { done: false }

  const pipelineResults = await runStreamingPipeline<ScopeAngle, Stage1Out, FetchedItem[]>(
    angles,
    async (angle) => {
      const searchRes = await callAgentSafe<SearchResult>(buildSearchPrompt(question, angle), {
        label: `Search: ${angle.label}`,
        phase: "Search",
        schemaName: "SEARCH_SCHEMA",
        schema: SEARCH_SCHEMA,
        allowedTools: ["websearch"],
        model: parsedWorkerModel,
      })
      if (!searchRes || !Array.isArray(searchRes.results) || searchRes.results.length === 0) {
        return null
      }
      const admitted = budget.admit(angle.label, searchRes.results)
      if (admitted.length === 0) return null
      return { angle, admitted }
    },
    async (mid, runWithPermit) => {
      if (!fetchPhaseNotified.done) {
        fetchPhaseNotified.done = true
        await emitPhase("Fetch", "Fetching admitted sources and extracting claims.", {
          concurrency,
        })
      }
      return Promise.all(
        mid.admitted.map((item) =>
          runWithPermit(async (): Promise<FetchedItem> => {
            try {
              const extracted = await callAgentRaw<ExtractResult>(
                buildFetchPrompt(question, item, mid.angle.label),
                {
                  label: `Fetch: ${formatSourceLabel(item.url, item.title)}`,
                  phase: "Fetch",
                  schemaName: "EXTRACT_SCHEMA",
                  schema: EXTRACT_SCHEMA,
                  allowedTools: ["webfetch"],
                  model: parsedWorkerModel,
                },
              )
              if (!extracted) return null
              const claims: ExtractedClaim[] = (extracted.claims ?? []).map((c) => ({
                claim: c.claim,
                quote: c.quote,
                importance: c.importance,
                sourceUrl: item.url,
                sourceTitle: item.title,
                sourceQuality: extracted.sourceQuality,
                ...(extracted.publishDate ? { publishDate: extracted.publishDate } : {}),
                angle: mid.angle.label,
              }))
              const source: SourceRecord = {
                url: item.url,
                title: item.title,
                angle: mid.angle.label,
                sourceQuality: extracted.sourceQuality,
                ...(extracted.publishDate ? { publishDate: extracted.publishDate } : {}),
                claimsCount: claims.length,
              }
              return { source, claims }
            } catch (err) {
              if (isAbortError(err)) throw err
              return {
                source: {
                  url: item.url,
                  title: item.title,
                  angle: mid.angle.label,
                  sourceQuality: "unreliable",
                  claimsCount: 0,
                },
                claims: [],
              }
            }
          }),
        ),
      )
    },
    { concurrency, signal },
  )

  if (capturedAbort) throw capturedAbort
  checkAborted(signal)

  const allSources: SourceRecord[] = []
  const allClaims: ExtractedClaim[] = []
  for (const batch of pipelineResults) {
    if (!batch) continue
    for (const item of batch) {
      if (!item) continue
      allSources.push(item.source)
      allClaims.push(...item.claims)
    }
  }

  const rankedClaims = [...allClaims]
    .sort(
      (a, b) =>
        IMP_RANK[a.importance] - IMP_RANK[b.importance] ||
        QUAL_RANK[a.sourceQuality] - QUAL_RANK[b.sourceQuality],
    )
    .slice(0, maxVerifyClaims)

  // Return path 1: zero extracted claims
  if (rankedClaims.length === 0) {
    return {
      question,
      summary:
        "No claims extracted. " +
        allSources.length +
        " sources fetched, all empty/failed. " +
        budget.dupes.length +
        " URL dupes, " +
        budget.budgetDropped.length +
        " budget-dropped.",
      findings: [],
      caveats: "",
      openQuestions: [],
      refuted: [],
      unverified: [],
      sources: allSources,
      stats: buildStats({
        angles: angles.length,
        sourcesFetched: allSources.length,
        claimsExtracted: 0,
        claimsVerified: 0,
        confirmed: 0,
        killed: 0,
        unverified: 0,
        afterSynthesis: 0,
        urlDupes: budget.dupes.length,
        budgetDropped: budget.budgetDropped.length,
        agentCalls,
        durationMs: Date.now() - startMs,
      }),
    }
  }

  // Phase 3: Adversarial Verification
  await emitPhase(
    "Verify",
    `Running ${votesPerClaim}-vote adversarial verification on ${rankedClaims.length} ranked claim(s).`,
    { claimsToVerify: rankedClaims.length, votesPerClaim, refutationsRequired },
  )

  const verifySemaphore = createSemaphore(concurrency, signal)
  const verifyPanels = await Promise.all(
    rankedClaims.map((claim, claimIdx) =>
      runParallel<VerdictResult | null>(
        Array.from({ length: votesPerClaim }, (_, voterIdx) => async () =>
          callAgentSafe<VerdictResult>(
            buildVerifyPrompt(question, claim, voterIdx, votesPerClaim, refutationsRequired),
            {
              label: `Verify #${claimIdx + 1}.${voterIdx + 1}`,
              phase: "Verify",
              schemaName: "VERDICT_SCHEMA",
              schema: VERDICT_SCHEMA,
              allowedTools: ["websearch"],
              model: parsedWorkerModel,
            },
          ),
        ),
        concurrency,
        signal,
        verifySemaphore,
      ),
    ),
  )

  if (capturedAbort) throw capturedAbort
  checkAborted(signal)

  const confirmed: VotedClaim[] = []
  const killed: VotedClaim[] = []
  const unverified: VotedClaim[] = []

  rankedClaims.forEach((claim, index) => {
    const rawVerdicts = verifyPanels[index] ?? []
    const valid = rawVerdicts.filter((v): v is VerdictResult => v !== null)
    const refuted = valid.filter((v) => v.refuted).length
    const errored = votesPerClaim - valid.length

    const voted: VotedClaim = {
      ...claim,
      refutedCount: refuted,
      validVotes: valid.length,
      erroredVotes: errored,
      verdicts: valid,
    }

    const survives = valid.length >= refutationsRequired && refuted < refutationsRequired
    const isRefuted = refuted >= refutationsRequired

    if (survives) {
      confirmed.push(voted)
    } else if (isRefuted) {
      killed.push(voted)
    } else {
      unverified.push(voted)
    }
  })

  // Return path 2: zero confirmed claims
  if (confirmed.length === 0) {
    let summary: string
    if (killed.length === 0 && unverified.length > 0) {
      summary =
        "Could not verify any claims — all " +
        unverified.length +
        " verifier panels failed (likely rate-limiting or API errors). This is an infrastructure failure, not a research finding. Raw extracted claims returned below; retry or verify manually."
    } else if (unverified.length > 0) {
      summary =
        "No claims confirmed: " +
        killed.length +
        " claim(s) refuted and " +
        unverified.length +
        " claim(s) unverified due to verifier errors."
    } else {
      summary =
        "All " +
        killed.length +
        " extracted claim(s) were refuted during adversarial verification."
    }

    return {
      question,
      summary,
      findings: [],
      caveats: "",
      openQuestions: [],
      refuted: killed,
      unverified,
      sources: allSources,
      stats: buildStats({
        angles: angles.length,
        sourcesFetched: allSources.length,
        claimsExtracted: allClaims.length,
        claimsVerified: rankedClaims.length,
        confirmed: 0,
        killed: killed.length,
        unverified: unverified.length,
        afterSynthesis: 0,
        urlDupes: budget.dupes.length,
        budgetDropped: budget.budgetDropped.length,
        agentCalls,
        durationMs: Date.now() - startMs,
      }),
    }
  }

  // Phase 4: Synthesize
  await emitPhase("Synthesize", `Synthesizing ${confirmed.length} confirmed claim(s) into final report.`, {
    confirmed: confirmed.length,
    killed: killed.length,
    unverified: unverified.length,
  })

  const report = await callAgentSafe<ReportResult>(
    buildSynthesizePrompt(question, confirmed, killed, unverified, votesPerClaim),
    {
      label: "Synthesize",
      phase: "Synthesize",
      schemaName: "REPORT_SCHEMA",
      schema: REPORT_SCHEMA,
      allowedTools: [],
      model: parsedSynthesisModel,
    },
  )

  if (capturedAbort) throw capturedAbort
  checkAborted(signal)

  // Return path 3: synthesis failure salvage
  if (!report) {
    return {
      question,
      summary:
        "Synthesis failed — returning " +
        confirmed.length +
        " raw confirmed claims (" +
        killed.length +
        " refuted, " +
        unverified.length +
        " unverified).",
      findings: [],
      caveats: "",
      openQuestions: [],
      confirmed,
      refuted: killed,
      unverified,
      sources: allSources,
      stats: buildStats({
        angles: angles.length,
        sourcesFetched: allSources.length,
        claimsExtracted: allClaims.length,
        claimsVerified: rankedClaims.length,
        confirmed: confirmed.length,
        killed: killed.length,
        unverified: unverified.length,
        afterSynthesis: 0,
        urlDupes: budget.dupes.length,
        budgetDropped: budget.budgetDropped.length,
        agentCalls,
        durationMs: Date.now() - startMs,
      }),
    }
  }

  // Return path 4: full success
  const findings = Array.isArray(report.findings) ? report.findings : []
  const openQuestions = Array.isArray(report.openQuestions) ? report.openQuestions : []

  return {
    question,
    summary: report.summary,
    findings,
    caveats: report.caveats ?? "",
    openQuestions,
    refuted: killed,
    unverified,
    sources: allSources,
    stats: buildStats({
      angles: angles.length,
      sourcesFetched: allSources.length,
      claimsExtracted: allClaims.length,
      claimsVerified: rankedClaims.length,
      confirmed: confirmed.length,
      killed: killed.length,
      unverified: unverified.length,
      afterSynthesis: findings.length,
      urlDupes: budget.dupes.length,
      budgetDropped: budget.budgetDropped.length,
      agentCalls,
      durationMs: Date.now() - startMs,
    }),
  }
}
