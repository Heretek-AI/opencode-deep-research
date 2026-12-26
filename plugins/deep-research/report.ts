import { webText } from "./sanitize.ts"
import type {
  DeepResearchOutput,
  DeepResearchResult,
  SourceRecord,
  VotedClaim,
} from "./schemas.ts"

export type ReportMeta = {
  runId?: string
  runDir?: string
  depth?: string
  durationMs?: number
}

function escapeBackslashes(value: string): string {
  return value.replaceAll("\\", "\\\\")
}

function escapePipes(value: string): string {
  return value.replaceAll("|", "\\|")
}

function safeText(value: unknown): string {
  return escapeBracketLabel(escapePipes(escapeBackslashes(webText(value))))
}

function escapeBracketLabel(value: string): string {
  return value.replaceAll("[", "\\[").replaceAll("]", "\\]")
}

function sanitizeHttpUrl(raw: unknown): string | null {
  const cleaned = webText(raw).trim()
  if (!cleaned) return null
  let parsed: URL
  try {
    parsed = new URL(cleaned)
  } catch {
    return null
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null
  }
  return parsed.href
    .replaceAll("(", "%28")
    .replaceAll(")", "%29")
    .replaceAll("[", "%5B")
    .replaceAll("]", "%5D")
    .replaceAll("|", "%7C")
}

function formatSafeLink(url: unknown, label?: unknown): string {
  const safeUrl = sanitizeHttpUrl(url)
  const labelText = label !== undefined ? safeText(label) : safeText(url)
  if (!safeUrl) {
    return labelText || "unknown"
  }
  const safeLabel = labelText || safeUrl
  return `[${safeLabel}](${safeUrl})`
}

function formatVote(claim: VotedClaim): string {
  const keep = claim.validVotes - claim.refutedCount
  const base = `${keep}-${claim.refutedCount}`
  return claim.erroredVotes > 0 ? `${base} (${claim.erroredVotes} errored)` : base
}

function formatDuration(ms: number | undefined): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return null
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(2)}s`
}

function renderMetadataSection(meta?: ReportMeta, fallbackDurationMs?: number): string[] {
  const lines: string[] = []
  if (meta?.runId) lines.push(`- **Run ID:** ${safeText(meta.runId)}`)
  if (meta?.depth) lines.push(`- **Depth:** ${safeText(meta.depth)}`)
  const duration = formatDuration(meta?.durationMs ?? fallbackDurationMs)
  if (duration) lines.push(`- **Duration:** ${duration}`)
  if (meta?.runDir) lines.push(`- **Run Directory:** ${safeText(meta.runDir)}`)
  return lines
}

function renderFindingsSection(output: DeepResearchOutput): string[] {
  const lines: string[] = ["## Findings", ""]
  if (output.findings.length === 0) {
    lines.push("No synthesized findings available.", "")
    return lines
  }

  output.findings.forEach((finding, index) => {
    const conf = safeText(finding.confidence)
    const vote = finding.vote ? ` | **Vote:** ${safeText(finding.vote)}` : ""
    const sources =
      finding.sources.length > 0
        ? finding.sources.map((src) => formatSafeLink(src)).join(", ")
        : "None"

    lines.push(`### ${index + 1}. ${safeText(finding.claim)}`)
    lines.push("")
    lines.push(`- **Confidence:** ${conf}${vote}`)
    lines.push(`- **Evidence:** ${safeText(finding.evidence)}`)
    lines.push(`- **Sources:** ${sources}`)
    lines.push("")
  })

  return lines
}

function renderSalvagedSection(confirmed: VotedClaim[]): string[] {
  const lines: string[] = [
    "## Salvaged Confirmed Claims",
    "",
    "Synthesis could not be completed; the verified claims below are provided directly.",
    "",
  ]

  confirmed.forEach((claim, index) => {
    const best = [...claim.verdicts].find((v) => !v.refuted)
    const source = formatSafeLink(claim.sourceUrl, claim.sourceTitle || claim.sourceUrl)
    lines.push(`### ${index + 1}. ${safeText(claim.claim)}`)
    lines.push("")
    lines.push(
      `- **Vote:** ${formatVote(claim)} | **Source Quality:** ${safeText(claim.sourceQuality)}`,
    )
    lines.push(`- **Source:** ${source}`)
    lines.push(`- **Quote:** "${safeText(claim.quote)}"`)
    if (best) {
      lines.push(
        `- **Verifier Evidence (${safeText(best.confidence)}):** ${safeText(best.evidence)}`,
      )
    }
    lines.push("")
  })

  return lines
}

function renderRefutedSection(refuted: VotedClaim[]): string[] {
  const lines: string[] = ["## Refuted Claims", ""]
  if (refuted.length === 0) {
    lines.push("None.", "")
    return lines
  }

  for (const claim of refuted) {
    const source = formatSafeLink(claim.sourceUrl, claim.sourceTitle || claim.sourceUrl)
    const refutingVerdicts = claim.verdicts.filter((v) => v.refuted)
    const evidence =
      refutingVerdicts.length > 0 ? safeText(refutingVerdicts[0].evidence) : "Refuted by verifier panel."
    const counter = refutingVerdicts.find((v) => v.counterSource)?.counterSource
    lines.push(
      `- **${safeText(claim.claim)}** (vote ${formatVote(claim)}, source: ${source})`,
    )
    lines.push(`  - Quote: "${safeText(claim.quote)}"`)
    lines.push(`  - Refutation evidence: ${evidence}`)
    if (counter) {
      lines.push(`  - Counter-source: ${formatSafeLink(counter)}`)
    }
  }
  lines.push("")
  return lines
}

function renderUnverifiedSection(unverified: VotedClaim[]): string[] {
  const lines: string[] = ["## Unverified Claims", ""]
  if (unverified.length === 0) {
    lines.push("None.", "")
    return lines
  }

  const totalErrored = unverified.reduce((sum, c) => sum + c.erroredVotes, 0)
  lines.push(
    `${unverified.length} claim(s) could not be verified due to verifier infrastructure errors (${totalErrored} errored vote(s)).`,
    "",
  )

  for (const claim of unverified) {
    const source = formatSafeLink(claim.sourceUrl, claim.sourceTitle || claim.sourceUrl)
    lines.push(
      `- **${safeText(claim.claim)}** (vote ${formatVote(claim)}, source: ${source})`,
    )
    lines.push(`  - Quote: "${safeText(claim.quote)}"`)
  }
  lines.push("")
  return lines
}

function renderSourcesTable(sources: SourceRecord[]): string[] {
  const lines: string[] = ["## Sources", ""]
  if (sources.length === 0) {
    lines.push("No sources fetched.", "")
    return lines
  }

  lines.push("| # | Source | Angle | Quality | Published | Claims |")
  lines.push("| --- | --- | --- | --- | --- | --- |")
  sources.forEach((src, index) => {
    const link = formatSafeLink(src.url, src.title || src.url)
    const angle = safeText(src.angle)
    const quality = safeText(src.sourceQuality)
    const published = src.publishDate ? safeText(src.publishDate) : "-"
    lines.push(
      `| ${index + 1} | ${link} | ${angle} | ${quality} | ${published} | ${src.claimsCount} |`,
    )
  })
  lines.push("")
  return lines
}

function renderStatsSection(output: DeepResearchOutput): string[] {
  const s = output.stats
  return [
    "## Run Statistics",
    "",
    `- **Angles:** ${s.angles}`,
    `- **Sources Fetched:** ${s.sourcesFetched}`,
    `- **Claims Extracted:** ${s.claimsExtracted}`,
    `- **Claims Verified:** ${s.claimsVerified}`,
    `- **Confirmed:** ${s.confirmed}`,
    `- **Killed (Refuted):** ${s.killed}`,
    `- **Unverified:** ${s.unverified}`,
    `- **After Synthesis:** ${s.afterSynthesis}`,
    `- **URL Dupes:** ${s.urlDupes}`,
    `- **Budget Dropped:** ${s.budgetDropped}`,
    `- **Agent Calls:** ${s.agentCalls}`,
    `- **Duration (ms):** ${s.durationMs}`,
    "",
  ]
}

export function renderMarkdownReport(
  result: DeepResearchResult,
  meta?: ReportMeta,
): string {
  if ("error" in result) {
    const lines = ["# Deep Research Report", ""]
    const metaLines = renderMetadataSection(meta)
    if (metaLines.length > 0) {
      lines.push(...metaLines, "")
    }
    lines.push("## Error", "", safeText(result.error), "")
    return lines.join("\n")
  }

  const lines: string[] = ["# Deep Research Report", ""]
  const metaLines = renderMetadataSection(meta, result.stats.durationMs)
  if (metaLines.length > 0) {
    lines.push(...metaLines, "")
  }

  lines.push("## Question", "", safeText(result.question), "")
  lines.push("## Executive Summary", "", safeText(result.summary), "")
  lines.push(...renderFindingsSection(result))

  if (Array.isArray(result.confirmed) && result.confirmed.length > 0) {
    lines.push(...renderSalvagedSection(result.confirmed))
  }

  lines.push("## Caveats & Open Questions", "")
  lines.push(`**Caveats:** ${result.caveats ? safeText(result.caveats) : "None noted."}`, "")
  if (result.openQuestions.length > 0) {
    lines.push("**Open Questions:**", "")
    for (const q of result.openQuestions) {
      lines.push(`- ${safeText(q)}`)
    }
    lines.push("")
  }

  lines.push(...renderRefutedSection(result.refuted))
  lines.push(...renderUnverifiedSection(result.unverified))
  lines.push(...renderSourcesTable(result.sources))
  lines.push(...renderStatsSection(result))

  return lines.join("\n")
}
