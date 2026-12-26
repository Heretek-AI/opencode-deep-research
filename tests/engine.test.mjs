import assert from "node:assert/strict"
import test from "node:test"
import { DEPTH_PRESETS, runDeepResearch } from "../plugins/deep-research/engine.ts"

const CANONICAL_STAT_KEYS = [
  "angles",
  "sourcesFetched",
  "claimsExtracted",
  "claimsVerified",
  "confirmed",
  "killed",
  "unverified",
  "afterSynthesis",
  "urlDupes",
  "budgetDropped",
  "agentCalls",
  "durationMs",
].sort()

function assertCanonicalStats(stats) {
  assert.deepEqual(Object.keys(stats).sort(), CANONICAL_STAT_KEYS)
  for (const key of CANONICAL_STAT_KEYS) {
    assert.equal(typeof stats[key], "number", `stat ${key} should be a number`)
    assert.equal(Number.isFinite(stats[key]), true, `stat ${key} should be finite`)
  }
}

test("DEPTH_PRESETS match Claude Code 2.1.352 defaults", () => {
  assert.deepEqual(DEPTH_PRESETS.quick, {
    targetAngles: 3,
    maxFetch: 6,
    maxVerifyClaims: 10,
    votesPerClaim: 3,
    refutationsRequired: 2,
  })
  assert.deepEqual(DEPTH_PRESETS.standard, {
    targetAngles: 5,
    maxFetch: 15,
    maxVerifyClaims: 25,
    votesPerClaim: 3,
    refutationsRequired: 2,
  })
  assert.deepEqual(DEPTH_PRESETS.exhaustive, {
    targetAngles: 6,
    maxFetch: 20,
    maxVerifyClaims: 35,
    votesPerClaim: 3,
    refutationsRequired: 2,
  })
})

test("pre-Phase-0 validation rejects empty question, invalid vote thresholds, and malformed model refs without calling runAgent", async () => {
  let calls = 0
  const runner = async () => {
    calls++
    return null
  }

  const emptyQ = await runDeepResearch(runner, { question: "   " })
  assert.ok("error" in emptyQ)
  assert.match(emptyQ.error, /No research question provided/)

  const badVotes = await runDeepResearch(runner, {
    question: "Valid question?",
    votesPerClaim: 2,
    refutationsRequired: 3,
  })
  assert.ok("error" in badVotes)
  assert.match(badVotes.error, /refutationsRequired \(3\) cannot exceed votesPerClaim \(2\)/)

  for (const badModel of ["gpt-4o", "/gpt-4o", "openai/", ""]) {
    const badWorker = await runDeepResearch(runner, {
      question: "Valid question?",
      workerModel: badModel,
    })
    assert.ok("error" in badWorker, `expected error for workerModel=${badModel}`)
    assert.match(badWorker.error, /Expected 'providerID\/modelId'/)

    const badSynth = await runDeepResearch(runner, {
      question: "Valid question?",
      synthesisModel: badModel,
    })
    assert.ok("error" in badSynth, `expected error for synthesisModel=${badModel}`)
    assert.match(badSynth.error, /Expected 'providerID\/modelId'/)
  }

  assert.equal(calls, 0)
})

test("happy path ranks top 25 claims, aggregates tri-state verdicts (3-0, 2-1, 1-2, 0-3, 1-0+2err), and passes parsed models", async () => {
  const seenModels = []
  const phases = []
  const logs = []

  const runner = async (prompt, opts) => {
    seenModels.push({ phase: opts.phase, model: opts.model, tools: opts.allowedTools })

    if (opts.phase === "Scope") {
      return {
        angles: [
          { label: "Angle1", query: "q1" },
          { label: "Angle2", query: "q2" },
          { label: "Angle3", query: "q3" },
        ],
      }
    }

    if (opts.phase === "Search") {
      const idx = opts.label.endsWith("1") ? 1 : opts.label.endsWith("2") ? 2 : 3
      return {
        results: [
          {
            url: `https://example.com/a${idx}`,
            title: `Source ${idx}`,
            relevance: "high",
          },
          // Cross-angle duplicate of a1
          {
            url: "https://www.example.com/a1/?utm_source=test",
            title: "Dup A1",
            relevance: "medium",
          },
        ],
      }
    }

    if (opts.phase === "Fetch") {
      if (prompt.includes("/a1")) {
        // 10 claims with mixed importance & primary quality
        return {
          sourceQuality: "primary",
          publishDate: "2026-01-01",
          claims: [
            { claim: "C-survive-3-0", quote: "q", importance: "central" },
            { claim: "C-survive-2-1", quote: "q", importance: "central" },
            { claim: "C-kill-1-2", quote: "q", importance: "central" },
            { claim: "C-kill-0-3", quote: "q", importance: "central" },
            { claim: "C-unverified-1-0-2err", quote: "q", importance: "central" },
            ...Array.from({ length: 5 }, (_, i) => ({
              claim: `C-central-extra-${i}`,
              quote: "q",
              importance: "central",
            })),
          ],
        }
      }
      if (prompt.includes("/a2")) {
        return {
          sourceQuality: "secondary",
          claims: Array.from({ length: 10 }, (_, i) => ({
            claim: `C-supporting-${i}`,
            quote: "q",
            importance: "supporting",
          })),
        }
      }
      // /a3 yields 10 tangential forum claims -> total 30 extracted, sliced to 25 (drops 5 tangential!)
      return {
        sourceQuality: "forum",
        claims: Array.from({ length: 10 }, (_, i) => ({
          claim: `C-tangential-${i}`,
          quote: "q",
          importance: "tangential",
        })),
      }
    }

    if (opts.phase === "Verify") {
      const voter = Number(opts.label.split(".")[1]) // 1, 2, 3
      if (prompt.includes("C-survive-3-0")) {
        return { refuted: false, evidence: "solid", confidence: "high" }
      }
      if (prompt.includes("C-survive-2-1")) {
        return { refuted: voter === 1, evidence: "mixed", confidence: "medium" }
      }
      if (prompt.includes("C-kill-1-2")) {
        return {
          refuted: voter <= 2,
          evidence: "contradicted",
          confidence: "high",
          counterSource: "https://counter.example.com",
        }
      }
      if (prompt.includes("C-kill-0-3")) {
        return { refuted: true, evidence: "false", confidence: "high" }
      }
      if (prompt.includes("C-unverified-1-0-2err")) {
        if (voter === 1) return { refuted: false, evidence: "ok", confidence: "low" }
        return null // 2 errored votes
      }
      // All other claims survive 3-0
      return { refuted: false, evidence: "verified", confidence: "medium" }
    }

    if (opts.phase === "Synthesize") {
      return {
        summary: "Synthesized answer.",
        findings: [
          {
            claim: "Key finding",
            confidence: "high",
            sources: ["https://example.com/a1"],
            evidence: "Multiple primary claims.",
            vote: "3-0",
          },
        ],
        caveats: "One claim unverified.",
        openQuestions: ["Follow-up?"],
      }
    }

    return null
  }

  const res = await runDeepResearch(runner, {
    question: "How does X work?",
    depth: "standard",
    workerModel: "openai/gpt-4o-mini",
    synthesisModel: "anthropic/claude-sonnet-4",
    onPhase: (phase) => phases.push(phase),
    onLog: (msg) => logs.push(msg),
  })

  assert.equal("error" in res, false)
  assert.equal(res.summary, "Synthesized answer.")
  assert.equal(res.findings.length, 1)
  assert.equal(res.refuted.length, 2)
  assert.equal(res.unverified.length, 1)
  assert.equal(res.unverified[0].claim, "C-unverified-1-0-2err")
  assert.equal(res.unverified[0].validVotes, 1)
  assert.equal(res.unverified[0].erroredVotes, 2)
  assert.equal(res.confirmed, undefined)

  // Verify ranking sliced off the last 5 tangential claims (30 extracted -> 25 verified)
  assertCanonicalStats(res.stats)
  assert.equal(res.stats.angles, 3)
  assert.equal(res.stats.sourcesFetched, 3)
  assert.equal(res.stats.claimsExtracted, 30)
  assert.equal(res.stats.claimsVerified, 25)
  assert.equal(res.stats.confirmed, 22)
  assert.equal(res.stats.killed, 2)
  assert.equal(res.stats.unverified, 1)
  assert.equal(res.stats.afterSynthesis, 1)
  assert.equal(res.stats.urlDupes, 3) // a1 duplicated in Angle1, Angle2, and Angle3

  // Verify model routing
  const scopeCall = seenModels.find((m) => m.phase === "Scope")
  const synthCall = seenModels.find((m) => m.phase === "Synthesize")
  const searchCall = seenModels.find((m) => m.phase === "Search")
  assert.deepEqual(scopeCall.model, { providerID: "anthropic", id: "claude-sonnet-4" })
  assert.deepEqual(scopeCall.tools, [])
  assert.deepEqual(synthCall.model, { providerID: "anthropic", id: "claude-sonnet-4" })
  assert.deepEqual(synthCall.tools, [])
  assert.deepEqual(searchCall.model, { providerID: "openai", id: "gpt-4o-mini" })
  assert.deepEqual(searchCall.tools, ["websearch"])

  assert.deepEqual(phases, ["Scope", "Search", "Fetch", "Verify", "Synthesize"])
  assert.ok(logs.length >= 1)
})

test("scope failure returns structured error", async () => {
  const res = await runDeepResearch(async () => null, { question: "Why?" })
  assert.deepEqual(res, {
    error: "Scope agent returned no result — cannot decompose the research question.",
  })
})

test("Fetch null is dropped cleanly while Fetch throw is recorded as unreliable, and zero claims returns canonical stats", async () => {
  const runner = async (_prompt, opts) => {
    if (opts.phase === "Scope") {
      return {
        angles: [
          { label: "A", query: "qa" },
          { label: "B", query: "qb" },
          { label: "C", query: "qc" },
        ],
      }
    }
    if (opts.phase === "Search") {
      if (opts.label.endsWith("A")) {
        return {
          results: [
            { url: "https://example.com/null-fetch", title: "NullFetch", relevance: "high" },
            { url: "https://example.com/throw-fetch", title: "ThrowFetch", relevance: "high" },
          ],
        }
      }
      return null
    }
    if (opts.phase === "Fetch") {
      if (opts.label.includes("null-fetch") || _prompt.includes("null-fetch")) {
        return null
      }
      throw new Error("network timeout")
    }
    return null
  }

  const res = await runDeepResearch(runner, { question: "Zero claims?" })
  assert.equal("error" in res, false)
  assert.equal(res.sources.length, 1)
  assert.equal(res.sources[0].url, "https://example.com/throw-fetch")
  assert.equal(res.sources[0].sourceQuality, "unreliable")
  assert.equal(res.sources[0].claimsCount, 0)
  assert.equal(
    res.summary,
    "No claims extracted. 1 sources fetched, all empty/failed. 0 URL dupes, 0 budget-dropped.",
  )
  assertCanonicalStats(res.stats)
  assert.equal(res.stats.sourcesFetched, 1)
  assert.equal(res.stats.claimsExtracted, 0)
})

test("zero confirmed claims handles all-infra-error, mixed, and all-refuted summaries with canonical stats", async () => {
  const makeRunner = (verifyMode) => async (_prompt, opts) => {
    if (opts.phase === "Scope") {
      return {
        angles: [
          { label: "A", query: "qa" },
          { label: "B", query: "qb" },
          { label: "C", query: "qc" },
        ],
      }
    }
    if (opts.phase === "Search") {
      if (!opts.label.endsWith("A")) return null
      return {
        results: [{ url: "https://example.com/s1", title: "S1", relevance: "high" }],
      }
    }
    if (opts.phase === "Fetch") {
      return {
        sourceQuality: "primary",
        claims: [
          { claim: "Claim 1", quote: "q1", importance: "central" },
          { claim: "Claim 2", quote: "q2", importance: "central" },
        ],
      }
    }
    if (opts.phase === "Verify") {
      if (verifyMode === "infra") return null
      if (verifyMode === "mixed") {
        return _prompt.includes("Claim 1")
          ? { refuted: true, evidence: "bad", confidence: "high" }
          : null
      }
      return { refuted: true, evidence: "bad", confidence: "high" }
    }
    throw new Error(`Unexpected phase ${opts.phase}`)
  }

  const infraRes = await runDeepResearch(makeRunner("infra"), { question: "Q?" })
  assert.match(infraRes.summary, /Could not verify any claims — all 2 verifier panels failed/)
  assert.equal(infraRes.unverified.length, 2)
  assert.equal(infraRes.refuted.length, 0)
  assertCanonicalStats(infraRes.stats)

  const mixedRes = await runDeepResearch(makeRunner("mixed"), { question: "Q?" })
  assert.match(mixedRes.summary, /1 claim\(s\) refuted and 1 claim\(s\) unverified/)
  assert.equal(mixedRes.refuted.length, 1)
  assert.equal(mixedRes.unverified.length, 1)
  assertCanonicalStats(mixedRes.stats)

  const allRefutedRes = await runDeepResearch(makeRunner("refuted"), { question: "Q?" })
  assert.match(allRefutedRes.summary, /All 2 extracted claim\(s\) were refuted/)
  assert.equal(allRefutedRes.refuted.length, 2)
  assert.equal(allRefutedRes.unverified.length, 0)
  assertCanonicalStats(allRefutedRes.stats)
})

test("synthesis failure triggers raw-claim salvage with canonical stats", async () => {
  const runner = async (_prompt, opts) => {
    if (opts.phase === "Scope") {
      return {
        angles: [
          { label: "A", query: "qa" },
          { label: "B", query: "qb" },
          { label: "C", query: "qc" },
        ],
      }
    }
    if (opts.phase === "Search") {
      return opts.label.endsWith("A")
        ? { results: [{ url: "https://example.com/s1", title: "S1", relevance: "high" }] }
        : null
    }
    if (opts.phase === "Fetch") {
      return {
        sourceQuality: "primary",
        claims: [{ claim: "Surviving Claim", quote: "Direct quote", importance: "central" }],
      }
    }
    if (opts.phase === "Verify") {
      return { refuted: false, evidence: "Confirmed", confidence: "high" }
    }
    if (opts.phase === "Synthesize") {
      return null
    }
    return null
  }

  const res = await runDeepResearch(runner, { question: "Salvage test?" })
  assert.match(res.summary, /Synthesis failed — returning 1 raw confirmed claims/)
  assert.equal(res.findings.length, 0)
  assert.equal(res.confirmed?.length, 1)
  assert.equal(res.confirmed?.[0].claim, "Surviving Claim")
  assertCanonicalStats(res.stats)
  assert.equal(res.stats.confirmed, 1)
  assert.equal(res.stats.afterSynthesis, 0)
})

test("mid-run AbortSignal propagates AbortError instead of swallowing to null or salvage", async () => {
  const ac = new AbortController()
  const runner = async (_prompt, opts) => {
    if (opts.phase === "Scope") {
      return {
        angles: [
          { label: "A", query: "qa" },
          { label: "B", query: "qb" },
          { label: "C", query: "qc" },
        ],
      }
    }
    if (opts.phase === "Search") {
      return { results: [{ url: "https://example.com/s1", title: "S1", relevance: "high" }] }
    }
    if (opts.phase === "Fetch") {
      return {
        sourceQuality: "primary",
        claims: [{ claim: "C1", quote: "q", importance: "central" }],
      }
    }
    if (opts.phase === "Verify") {
      ac.abort(new Error("user cancelled"))
      const err = new Error("user cancelled")
      err.name = "AbortError"
      throw err
    }
    return null
  }

  await assert.rejects(
    runDeepResearch(runner, { question: "Abort test?", signal: ac.signal }),
    (err) => err && err.name === "AbortError",
  )

  // Also ensure direct AbortError thrown by runner without signal.aborted is not swallowed
  const directAbortRunner = async (_prompt, opts) => {
    if (opts.phase === "Scope") {
      const err = new Error("aborted directly")
      err.name = "AbortError"
      throw err
    }
    return null
  }

  await assert.rejects(
    runDeepResearch(directAbortRunner, { question: "Direct abort?" }),
    (err) => err && err.name === "AbortError",
  )
})

test("OPENCODE_DEEP_RESEARCH_CONCURRENCY bounds concurrent worker calls between 1 and 20", async () => {
  const prev = process.env.OPENCODE_DEEP_RESEARCH_CONCURRENCY
  try {
    process.env.OPENCODE_DEEP_RESEARCH_CONCURRENCY = "2"
    let active = 0
    let maxActive = 0

    const runner = async (_prompt, opts) => {
      active++
      maxActive = Math.max(maxActive, active)
      await new Promise((r) => setTimeout(r, 15))
      active--

      if (opts.phase === "Scope") {
        return {
          angles: [
            { label: "A", query: "qa" },
            { label: "B", query: "qb" },
            { label: "C", query: "qc" },
            { label: "D", query: "qd" },
          ],
        }
      }
      if (opts.phase === "Search") {
        return {
          results: [{ url: `https://example.com/${opts.label}`, title: opts.label, relevance: "high" }],
        }
      }
      if (opts.phase === "Fetch") {
        return {
          sourceQuality: "primary",
          claims: [{ claim: `Claim ${opts.label}`, quote: "q", importance: "central" }],
        }
      }
      if (opts.phase === "Verify") {
        return { refuted: false, evidence: "ok", confidence: "high" }
      }
      if (opts.phase === "Synthesize") {
        return {
          summary: "Done.",
          findings: [
            { claim: "F1", confidence: "high", sources: ["https://example.com/a"], evidence: "ok" },
          ],
          caveats: "None.",
          openQuestions: [],
        }
      }
      return null
    }

    const res = await runDeepResearch(runner, { question: "Concurrency test?" })
    assert.equal("error" in res, false)
    assert.ok(maxActive <= 2, `expected maxActive <= 2, got ${maxActive}`)
  } finally {
    if (prev === undefined) delete process.env.OPENCODE_DEEP_RESEARCH_CONCURRENCY
    else process.env.OPENCODE_DEEP_RESEARCH_CONCURRENCY = prev
  }
})
