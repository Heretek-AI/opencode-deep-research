export const SCOPE_SCHEMA = {
  type: "object",
  required: ["angles"],
  properties: {
    angles: {
      type: "array",
      minItems: 3,
      maxItems: 6,
      items: {
        type: "object",
        required: ["label", "query"],
        properties: {
          label: { type: "string" },
          query: { type: "string" },
          rationale: { type: "string" },
        },
      },
    },
  },
} as const

export const SEARCH_SCHEMA = {
  type: "object",
  required: ["results"],
  properties: {
    results: {
      type: "array",
      maxItems: 6,
      items: {
        type: "object",
        required: ["url", "title", "relevance"],
        properties: {
          url: { type: "string" },
          title: { type: "string" },
          snippet: { type: "string" },
          relevance: { enum: ["high", "medium", "low"] },
        },
      },
    },
  },
} as const

export const EXTRACT_SCHEMA = {
  type: "object",
  required: ["claims", "sourceQuality"],
  properties: {
    sourceQuality: { enum: ["primary", "secondary", "blog", "forum", "unreliable"] },
    publishDate: { type: "string" },
    claims: {
      type: "array",
      maxItems: 5,
      items: {
        type: "object",
        required: ["claim", "quote", "importance"],
        properties: {
          claim: { type: "string" },
          quote: { type: "string" },
          importance: { enum: ["central", "supporting", "tangential"] },
        },
      },
    },
  },
} as const

export const VERDICT_SCHEMA = {
  type: "object",
  required: ["refuted", "evidence", "confidence"],
  properties: {
    refuted: { type: "boolean" },
    evidence: { type: "string" },
    confidence: { enum: ["high", "medium", "low"] },
    counterSource: { type: "string" },
  },
} as const

export const REPORT_SCHEMA = {
  type: "object",
  required: ["summary", "findings", "caveats"],
  properties: {
    summary: { type: "string" },
    findings: {
      type: "array",
      items: {
        type: "object",
        required: ["claim", "confidence", "sources", "evidence"],
        properties: {
          claim: { type: "string" },
          confidence: { enum: ["high", "medium", "low"] },
          sources: { type: "array", items: { type: "string" } },
          evidence: { type: "string" },
          vote: { type: "string" },
        },
      },
    },
    caveats: { type: "string" },
    openQuestions: { type: "array", items: { type: "string" } },
  },
} as const

export type ScopeAngle = {
  label: string
  query: string
  rationale?: string
}

export type ScopeResult = {
  angles: ScopeAngle[]
}

export type SearchResultItem = {
  url: string
  title: string
  snippet?: string
  relevance: "high" | "medium" | "low"
}

export type SearchResult = {
  results: SearchResultItem[]
}

export type ExtractedClaimRaw = {
  claim: string
  quote: string
  importance: "central" | "supporting" | "tangential"
}

export type ExtractResult = {
  sourceQuality: "primary" | "secondary" | "blog" | "forum" | "unreliable"
  publishDate?: string
  claims: ExtractedClaimRaw[]
}

export type ExtractedClaim = {
  claim: string
  quote: string
  importance: "central" | "supporting" | "tangential"
  sourceUrl: string
  sourceTitle: string
  sourceQuality: ExtractResult["sourceQuality"]
  publishDate?: string
  angle: string
}

export type VerdictResult = {
  refuted: boolean
  evidence: string
  confidence: "high" | "medium" | "low"
  counterSource?: string
}

export type VotedClaim = ExtractedClaim & {
  refutedCount: number
  validVotes: number
  erroredVotes: number
  verdicts: VerdictResult[]
}

export type ReportFinding = {
  claim: string
  confidence: "high" | "medium" | "low"
  sources: string[]
  evidence: string
  vote?: string
}

export type ReportResult = {
  summary: string
  findings: ReportFinding[]
  caveats: string
  openQuestions?: string[]
}

export type SourceRecord = {
  url: string
  title: string
  angle: string
  sourceQuality: ExtractResult["sourceQuality"]
  publishDate?: string
  claimsCount: number
}

export type ResearchStats = {
  angles: number
  sourcesFetched: number
  claimsExtracted: number
  claimsVerified: number
  confirmed: number
  killed: number
  unverified: number
  afterSynthesis: number
  urlDupes: number
  budgetDropped: number
  agentCalls: number
  durationMs: number
}

export type DeepResearchOutput = {
  question: string
  summary: string
  findings: ReportFinding[]
  caveats: string
  openQuestions: string[]
  confirmed?: VotedClaim[]
  refuted: VotedClaim[]
  unverified: VotedClaim[]
  sources: SourceRecord[]
  stats: ResearchStats
}

export type DeepResearchError = {
  error: string
}

export type DeepResearchResult = DeepResearchOutput | DeepResearchError

export type ModelRef = {
  id: string
  providerID: string
  variant?: string
}

type SchemaNode = Record<string, unknown>

type ValidationIssue = {
  path: Array<string | number>
  message: string
}

const STRICT_INPUT = Symbol.for("opencode-deep-research.strictInput")

export const SUPPORTED_KEYWORDS = Object.freeze([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "const",
  "anyOf",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minLength",
  "maxLength",
  "pattern",
  "minItems",
  "maxItems",
  "uniqueItems",
  "description",
  "title",
])

const TYPES = new Set(["object", "array", "string", "number", "integer", "boolean", "null"])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function segmentText(text: string, segment: string | number): string {
  if (typeof segment === "number") return `${text}[${segment}]`
  if (text) return `${text}.${segment}`
  return String(segment)
}

function pathText(path: Array<string | number>): string {
  return path.reduce<string>((text, segment) => segmentText(text, segment), "") || "root"
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false
  return JSON.stringify(a) === JSON.stringify(b)
}

function describeType(value: unknown): string {
  if (value === null) return "null"
  if (Array.isArray(value)) return "array"
  return typeof value
}

function failIssue(issues: ValidationIssue[], path: Array<string | number>, message: string): void {
  issues.push({ path: [...path], message })
}

function validateAnyOf(
  schema: SchemaNode,
  value: unknown,
  path: Array<string | number>,
  issues: ValidationIssue[],
  strictMode: boolean,
): boolean {
  const anyOf = schema.anyOf as SchemaNode[]
  const branchFailures: string[] = []
  const matches = anyOf.some((child, index) => {
    const nested: ValidationIssue[] = []
    validateValue(child, value, path, nested, strictMode)
    if (nested.length === 0) return true
    const label =
      (typeof child.title === "string" && child.title) ||
      (typeof child.type === "string" && child.type) ||
      `branch[${index}]`
    const detail = nested
      .slice(0, 4)
      .map((issue) => {
        const relPath = issue.path.slice(path.length)
        const loc = relPath.length > 0 ? `${pathText(relPath)}: ` : ""
        return `${loc}${issue.message}`
      })
      .join(", ")
    const more = nested.length > 4 ? `, ...and ${nested.length - 4} more` : ""
    branchFailures.push(`branch ${index} (${label}): ${detail}${more}`)
    return false
  })
  if (!matches) {
    const detail = branchFailures.slice(0, 4).join("; ")
    const more =
      branchFailures.length > 4 ? `; ...and ${branchFailures.length - 4} more branch(es)` : ""
    failIssue(issues, path, `must match one of the allowed shapes (${detail}${more})`)
    return false
  }
  return true
}

function validateObjectValue(
  schema: SchemaNode,
  value: unknown,
  path: Array<string | number>,
  issues: ValidationIssue[],
  strictMode: boolean,
): void {
  if (!isRecord(value)) {
    failIssue(issues, path, `expected object, received ${describeType(value)}`)
    return
  }
  const required = Array.isArray(schema.required) ? (schema.required as string[]) : []
  for (const name of required) {
    if (!Object.hasOwn(value, name) || value[name] === undefined) {
      failIssue(issues, [...path, name], "required property is missing")
    }
  }
  const properties = isRecord(schema.properties) ? (schema.properties as Record<string, SchemaNode>) : undefined
  for (const [name, item] of Object.entries(value)) {
    if (item === undefined) continue
    if (properties && Object.hasOwn(properties, name)) {
      validateValue(properties[name], item, [...path, name], issues, strictMode)
      continue
    }
    if (schema.additionalProperties === true) continue
    if (isRecord(schema.additionalProperties)) {
      validateValue(schema.additionalProperties, item, [...path, name], issues, strictMode)
      continue
    }
    if (schema.additionalProperties === false || strictMode) {
      failIssue(issues, [...path, name], "unknown property")
    }
  }
}

function validateArrayValue(
  schema: SchemaNode,
  value: unknown,
  path: Array<string | number>,
  issues: ValidationIssue[],
  strictMode: boolean,
): void {
  if (!Array.isArray(value)) {
    failIssue(issues, path, `expected array, received ${describeType(value)}`)
    return
  }
  if (typeof schema.minItems === "number" && value.length < schema.minItems) {
    failIssue(issues, path, `must contain at least ${schema.minItems} item(s)`)
  }
  if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
    failIssue(issues, path, `must contain at most ${schema.maxItems} item(s)`)
  }
  if (schema.uniqueItems === true) {
    const seen = new Set<string>()
    for (const item of value) {
      const key = JSON.stringify(item)
      if (seen.has(key)) failIssue(issues, path, "items must be unique")
      seen.add(key)
    }
  }
  if (isRecord(schema.items)) {
    const itemSchema = schema.items
    value.forEach((item, index) => validateValue(itemSchema, item, [...path, index], issues, strictMode))
  }
}

function validateStringValue(
  schema: SchemaNode,
  value: unknown,
  path: Array<string | number>,
  issues: ValidationIssue[],
): void {
  if (typeof value !== "string") {
    failIssue(issues, path, `expected string, received ${describeType(value)}`)
    return
  }
  const length = [...value].length
  if (typeof schema.minLength === "number" && length < schema.minLength) {
    failIssue(issues, path, `must be at least ${schema.minLength} character(s)`)
  }
  if (typeof schema.maxLength === "number" && length > schema.maxLength) {
    failIssue(issues, path, `must be at most ${schema.maxLength} character(s)`)
  }
  if (typeof schema.pattern === "string" && !new RegExp(schema.pattern).test(value)) {
    failIssue(issues, path, `must match pattern ${schema.pattern}`)
  }
}

function validateNumberValue(
  schema: SchemaNode,
  value: unknown,
  path: Array<string | number>,
  issues: ValidationIssue[],
): void {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    failIssue(issues, path, `expected ${String(schema.type)}, received ${describeType(value)}`)
    return
  }
  if (schema.type === "integer" && !Number.isInteger(value)) {
    failIssue(issues, path, "expected integer")
    return
  }
  if (typeof schema.minimum === "number" && value < schema.minimum) {
    failIssue(issues, path, `must be >= ${schema.minimum}`)
  }
  if (typeof schema.maximum === "number" && value > schema.maximum) {
    failIssue(issues, path, `must be <= ${schema.maximum}`)
  }
  if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) {
    failIssue(issues, path, `must be > ${schema.exclusiveMinimum}`)
  }
  if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) {
    failIssue(issues, path, `must be < ${schema.exclusiveMaximum}`)
  }
}

function validateValue(
  schema: SchemaNode,
  value: unknown,
  path: Array<string | number>,
  issues: ValidationIssue[],
  strictMode: boolean,
): void {
  if (value === undefined) {
    if (path.length === 0) {
      failIssue(issues, path, `expected ${typeof schema.type === "string" ? schema.type : "value"}, received undefined`)
    }
    return
  }
  if (Array.isArray(schema.enum)) {
    if (!schema.enum.some((candidate) => sameValue(candidate, value))) {
      failIssue(issues, path, `must be one of ${schema.enum.map((v) => JSON.stringify(v)).join(", ")}`)
      return
    }
  }
  if ("const" in schema && schema.const !== undefined && !sameValue(schema.const, value)) {
    failIssue(issues, path, `must equal ${JSON.stringify(schema.const)}`)
    return
  }
  if (Array.isArray(schema.anyOf) && !validateAnyOf(schema, value, path, issues, strictMode)) {
    return
  }

  switch (schema.type) {
    case "object":
      validateObjectValue(schema, value, path, issues, strictMode)
      return
    case "array":
      validateArrayValue(schema, value, path, issues, strictMode)
      return
    case "string":
      validateStringValue(schema, value, path, issues)
      return
    case "number":
    case "integer":
      validateNumberValue(schema, value, path, issues)
      return
    case "boolean":
      if (typeof value !== "boolean") {
        failIssue(issues, path, `expected boolean, received ${describeType(value)}`)
      }
      return
    case "null":
      if (value !== null) {
        failIssue(issues, path, `expected null, received ${describeType(value)}`)
      }
      return
    default:
      return
  }
}

export function validateJsonSchema<T = unknown>(
  value: unknown,
  schema: Record<string, unknown>,
): { ok: true; value: T } | { ok: false; errors: string[] } {
  const issues: ValidationIssue[] = []
  validateValue(schema, value, [], issues, false)
  if (issues.length === 0) {
    return { ok: true, value: value as T }
  }
  return {
    ok: false,
    errors: issues.map((issue) => `${pathText(issue.path)}: ${issue.message}`),
  }
}

export function extractJsonFromText(
  raw: string,
): { ok: true; value: unknown } | { ok: false; error: string } {
  if (typeof raw !== "string") {
    return { ok: false, error: "Response is not a string." }
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    return { ok: false, error: "Empty response text." }
  }

  try {
    return { ok: true, value: JSON.parse(trimmed) }
  } catch {
    // Fall through to fenced and balanced scans
  }

  const fencedPattern = /```(?:json|JSON)?\s*\r?\n?([\s\S]*?)```/g
  let match: RegExpExecArray | null
  while ((match = fencedPattern.exec(trimmed)) !== null) {
    const candidate = match[1].trim()
    if (!candidate) continue
    try {
      return { ok: true, value: JSON.parse(candidate) }
    } catch {
      // Try next fenced block
    }
  }

  // Single-pass stack scan for balanced JSON candidates. Only plausible JSON
  // bracket starts are pushed, so prose quotes/brackets (e.g. `The 12" model`,
  // `See [1]`, `Note [fig:`) do not corrupt string state, and long runs of
  // unmatched brackets stay linear-time. Preference order: top-level objects,
  // recoverable nested objects, top-level arrays, recoverable nested arrays.
  type Candidate = { ch: "{" | "["; start: number; end: number; value: unknown }
  const stack: Array<{ ch: "{" | "["; start: number }> = []
  const nested: Array<{ ch: "{" | "["; start: number; end: number }> = []
  const topValues: Candidate[] = []
  let inString = false
  let escaped = false

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === "\\") {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }

    if (ch === '"') {
      if (stack.length > 0) inString = true
      continue
    }

    if (ch === "{" || ch === "[") {
      if (looksLikeJsonStart(trimmed, i)) {
        stack.push({ ch, start: i })
      }
      continue
    }

    if (ch === "}" || ch === "]") {
      const expected = ch === "}" ? "{" : "["
      if (stack.length === 0 || stack[stack.length - 1].ch !== expected) continue
      const entry = stack.pop()
      if (!entry) continue
      if (stack.length === 0) {
        try {
          topValues.push({
            ch: entry.ch,
            start: entry.start,
            end: i + 1,
            value: JSON.parse(trimmed.slice(entry.start, i + 1)),
          })
        } catch {
          // Not valid JSON; keep scanning for other candidates.
        }
      } else {
        nested.push({ ch: entry.ch, start: entry.start, end: i + 1 })
      }
    }
  }

  const byStart = (a: { start: number }, b: { start: number }): number => a.start - b.start

  const topObjects = topValues.filter((c) => c.ch === "{").sort(byStart)
  if (topObjects.length > 0) {
    return { ok: true, value: topObjects[0].value }
  }

  const coveredByTopValue = (c: { start: number; end: number }): boolean =>
    topValues.some((t) => t.start <= c.start && c.end <= t.end)

  const nestedObjects = nested.filter((c) => c.ch === "{" && !coveredByTopValue(c)).sort(byStart)
  const nestedArrays = nested.filter((c) => c.ch === "[" && !coveredByTopValue(c)).sort(byStart)

  // Bound total JSON.parse work for recovered nested candidates.
  let parseBudget = 1_000_000
  const parseWithBudget = (
    c: { start: number; end: number },
  ): { ok: true; value: unknown } | { ok: false } => {
    const size = c.end - c.start
    if (parseBudget <= 0 || size > parseBudget) {
      parseBudget = 0
      return { ok: false }
    }
    parseBudget -= size
    try {
      return { ok: true, value: JSON.parse(trimmed.slice(c.start, c.end)) }
    } catch {
      return { ok: false }
    }
  }

  for (const candidate of nestedObjects) {
    if (parseBudget <= 0) break
    const parsed = parseWithBudget(candidate)
    if (parsed.ok) return { ok: true, value: parsed.value }
  }

  const topArrays = topValues.filter((c) => c.ch === "[").sort(byStart)
  if (topArrays.length > 0) {
    return { ok: true, value: topArrays[0].value }
  }

  for (const candidate of nestedArrays) {
    if (parseBudget <= 0) break
    const parsed = parseWithBudget(candidate)
    if (parsed.ok) return { ok: true, value: parsed.value }
  }

  return { ok: false, error: "No valid JSON object or array found in text." }
}

function looksLikeJsonStart(text: string, index: number): boolean {
  const opener = text[index]
  let i = index + 1
  while (i < text.length) {
    const c = text[i]
    if (c === " " || c === "\t" || c === "\n" || c === "\r") {
      i++
      continue
    }
    break
  }
  if (i >= text.length) return false
  const next = text[i]
  if (opener === "{") return next === "}" || next === '"'
  if (next === "]" || next === "{" || next === "[" || next === '"') return true
  if (next === "-" || (next >= "0" && next <= "9")) return true
  if (next === "t") return text.startsWith("true", i)
  if (next === "f") return text.startsWith("false", i)
  if (next === "n") return text.startsWith("null", i)
  return false
}

function assertSupportedKeywordsAndMeta(schema: SchemaNode, path: Array<string | number>): void {
  for (const key of Object.keys(schema)) {
    if (!SUPPORTED_KEYWORDS.includes(key)) {
      throw new Error(
        `strictInput: unsupported keyword "${key}" at ${pathText(path)}; ` +
          `supported: ${SUPPORTED_KEYWORDS.join(", ")}`,
      )
    }
  }
  if (schema.type !== undefined && (typeof schema.type !== "string" || !TYPES.has(schema.type))) {
    throw new Error(`strictInput: unsupported type ${JSON.stringify(schema.type)} at ${pathText(path)}`)
  }
  if (schema.type === undefined && schema.anyOf === undefined) {
    throw new Error(`strictInput: schema at ${pathText(path)} must declare "type" or "anyOf"`)
  }
  if (schema.enum !== undefined && (!Array.isArray(schema.enum) || schema.enum.length === 0)) {
    throw new Error(`strictInput: "enum" at ${pathText(path)} must be a non-empty array`)
  }
  if (schema.const !== undefined && schema.enum !== undefined) {
    throw new Error(`strictInput: "const" and "enum" cannot both appear at ${pathText(path)}`)
  }
}

function assertSupportedRequired(schema: SchemaNode, path: Array<string | number>): void {
  if (schema.required === undefined) return
  if (!Array.isArray(schema.required) || schema.required.some((name) => typeof name !== "string")) {
    throw new Error(`strictInput: "required" at ${pathText(path)} must be an array of strings`)
  }
  const properties = isRecord(schema.properties) ? schema.properties : undefined
  for (const name of schema.required) {
    if (properties !== undefined && !Object.hasOwn(properties, name)) {
      throw new Error(
        `strictInput: required property "${name}" at ${pathText(path)} is not declared in properties`,
      )
    }
  }
}

function assertSupportedObjectSchema(schema: SchemaNode, path: Array<string | number>): void {
  if (schema.properties !== undefined) {
    if (!isRecord(schema.properties)) {
      throw new Error(`strictInput: "properties" at ${pathText(path)} must be an object`)
    }
    for (const [name, child] of Object.entries(schema.properties)) {
      assertSupportedSchema(child, [...path, name])
    }
  }
  assertSupportedRequired(schema, path)
  if (
    schema.type === "object" &&
    schema.properties === undefined &&
    schema.additionalProperties === undefined
  ) {
    throw new Error(
      `strictInput: object schema at ${pathText(path)} must declare "properties" or "additionalProperties"; ` +
        `an unconstrained object cannot be validated strictly`,
    )
  }
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== "boolean") {
    if (!isRecord(schema.additionalProperties)) {
      throw new Error(
        `strictInput: "additionalProperties" at ${pathText(path)} must be a boolean or a schema`,
      )
    }
    assertSupportedSchema(schema.additionalProperties, [...path, "*"])
  }
}

function assertSupportedArrayAndUnion(schema: SchemaNode, path: Array<string | number>): void {
  if (schema.items !== undefined) {
    if (!isRecord(schema.items)) {
      throw new Error(`strictInput: "items" at ${pathText(path)} must be a schema object`)
    }
    assertSupportedSchema(schema.items, [...path, "[]"])
  }
  if (schema.type === "array" && schema.items === undefined) {
    throw new Error(`strictInput: array schema at ${pathText(path)} must declare "items"`)
  }
  if (schema.anyOf !== undefined) {
    if (!Array.isArray(schema.anyOf) || schema.anyOf.length === 0) {
      throw new Error(`strictInput: "anyOf" at ${pathText(path)} must be a non-empty array`)
    }
    schema.anyOf.forEach((child, index) =>
      assertSupportedSchema(child, [...path, `anyOf[${index}]`]),
    )
  }
}

function assertSupportedBounds(schema: SchemaNode, path: Array<string | number>): void {
  for (const key of ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"]) {
    const val = schema[key]
    if (val !== undefined && (typeof val !== "number" || !Number.isFinite(val))) {
      throw new Error(`strictInput: "${key}" at ${pathText(path)} must be a finite number`)
    }
  }
  for (const key of ["minLength", "maxLength", "minItems", "maxItems"]) {
    const val = schema[key]
    if (val !== undefined && (typeof val !== "number" || !Number.isInteger(val) || val < 0)) {
      throw new Error(`strictInput: "${key}" at ${pathText(path)} must be a non-negative integer`)
    }
  }
  if (schema.pattern !== undefined && typeof schema.pattern !== "string") {
    throw new Error(`strictInput: "pattern" at ${pathText(path)} must be a string`)
  }
}

function assertSupportedSchema(schema: unknown, path: Array<string | number> = []): SchemaNode {
  if (!isRecord(schema)) {
    throw new Error(`strictInput: schema at ${pathText(path)} must be an object`)
  }
  assertSupportedKeywordsAndMeta(schema, path)
  assertSupportedObjectSchema(schema, path)
  assertSupportedArrayAndUnion(schema, path)
  assertSupportedBounds(schema, path)
  return schema
}

function guardRepairPass(schema: unknown): void {
  if (!isRecord(schema)) return
  if (schema.type === "object" && schema.additionalProperties === false) {
    if (!("patternProperties" in schema)) {
      Object.defineProperty(schema, "patternProperties", {
        value: Object.freeze({}),
        enumerable: false,
        configurable: true,
      })
    }
    if (!("allOf" in schema)) {
      Object.defineProperty(schema, "allOf", {
        value: Object.freeze([]),
        enumerable: false,
        configurable: true,
      })
    }
  }
  if (isRecord(schema.properties)) {
    for (const child of Object.values(schema.properties)) {
      guardRepairPass(child)
    }
  }
  if (isRecord(schema.items)) {
    guardRepairPass(schema.items)
  }
  if (isRecord(schema.additionalProperties)) {
    guardRepairPass(schema.additionalProperties)
  }
  if (Array.isArray(schema.anyOf)) {
    for (const child of schema.anyOf) {
      guardRepairPass(child)
    }
  }
}

export type StrictStandardSchema<T = unknown> = {
  "~standard": {
    version: 1
    vendor: "opencode-deep-research"
    validate: (value: unknown) => { value: T } | { issues: ValidationIssue[] }
    jsonSchema: {
      input: (options?: { target?: string }) => Record<string, unknown>
      output: (options?: { target?: string }) => Record<string, unknown>
    }
  }
}

export function strictInput<T = unknown>(jsonSchema: Record<string, unknown>): StrictStandardSchema<T> {
  assertSupportedSchema(jsonSchema)
  guardRepairPass(jsonSchema)
  const standard: StrictStandardSchema<T> = {
    "~standard": {
      version: 1,
      vendor: "opencode-deep-research",
      validate(value: unknown) {
        const issues: ValidationIssue[] = []
        validateValue(jsonSchema, value, [], issues, true)
        return issues.length > 0 ? { issues } : { value: value as T }
      },
      jsonSchema: {
        input: () => jsonSchema,
        output: () => jsonSchema,
      },
    },
  }
  Object.defineProperty(standard, STRICT_INPUT, { value: true })
  return standard
}

export function isStrictInput(value: unknown): boolean {
  return typeof value === "object" && value !== null && (value as Record<symbol, unknown>)[STRICT_INPUT] === true
}
