import { createAbortError } from "./pipeline.ts"
import { buildJsonRepairPrompt } from "./prompts.ts"
import { extractJsonFromText, validateJsonSchema } from "./schemas.ts"
import type { ModelRef } from "./schemas.ts"

export type WorkerPhase = "Scope" | "Search" | "Fetch" | "Verify" | "Synthesize"

export type AgentRunOptions<T> = {
  label: string
  phase: WorkerPhase
  schemaName: string
  schema: Record<string, unknown>
  allowedTools: readonly ("websearch" | "webfetch")[]
  model?: ModelRef
  signal?: AbortSignal
}

export type AgentRunner = <T>(
  prompt: string,
  options: AgentRunOptions<T>,
) => Promise<T | null>

export type PermissionRuleLike = {
  action: string
  resource: string
  effect: "allow" | "deny" | "ask"
}

export type LocationPublicRef = {
  directory: string
  workspaceID?: string
}

export type SessionMessagePartLike = {
  type?: string
  text?: string
  [key: string]: unknown
}

export type SessionMessageLike = {
  type?: string
  role?: string
  error?: unknown
  content?: string | SessionMessagePartLike[]
  parts?: SessionMessagePartLike[]
  [key: string]: unknown
}

export type SessionInfoLike = {
  id: string
  agent?: string
  model?: ModelRef
  [key: string]: unknown
}

export type PluginContextLike = {
  location?: {
    directory?: string
    workspaceID?: string
    [key: string]: unknown
  }
  model?: {
    default?: () => Promise<ModelRef | undefined> | ModelRef | undefined
  }
  session: {
    create: (input: {
      title: string
      agent: string
      model?: ModelRef
      location?: LocationPublicRef
      permissions?: PermissionRuleLike[]
      metadata?: Record<string, unknown>
    }) => Promise<SessionInfoLike>
    get?: (input: { sessionID: string }) => Promise<SessionInfoLike | undefined>
    prompt: (input: {
      sessionID: string
      text: string
      delivery?: unknown
      skills?: Array<{ id: string }>
      metadata?: Record<string, unknown>
    }) => Promise<unknown>
    wait: (input: { sessionID: string }) => Promise<void>
    context: (input: {
      sessionID: string
    }) => Promise<SessionMessageLike[] | { messages?: SessionMessageLike[] }>
    interrupt: (input: { sessionID: string }) => Promise<void>
    remove: (input: { sessionID: string }) => Promise<void>
  }
  [key: string]: unknown
}

export type WorkerRunnerOptions = {
  callerSessionID?: string
  workerModel?: ModelRef
  synthesisModel?: ModelRef
  keepSessions?: boolean
}

function isValidModelRefObject(value: unknown): value is ModelRef {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  return (
    typeof rec.providerID === "string" &&
    rec.providerID.trim().length > 0 &&
    typeof rec.id === "string" &&
    rec.id.trim().length > 0
  )
}

export function parseModelRef(raw?: string | ModelRef): ModelRef | undefined {
  if (raw === undefined) return undefined
  if (typeof raw === "string") {
    const trimmed = raw.trim()
    const slashIdx = trimmed.indexOf("/")
    if (slashIdx <= 0) {
      throw new Error(`Invalid model reference "${raw}". Expected 'providerID/modelId'.`)
    }
    const providerID = trimmed.slice(0, slashIdx).trim()
    const id = trimmed.slice(slashIdx + 1).trim()
    if (!providerID || !id) {
      throw new Error(`Invalid model reference "${raw}". Expected 'providerID/modelId'.`)
    }
    return { providerID, id }
  }
  if (isValidModelRefObject(raw)) {
    const variant =
      typeof raw.variant === "string" && raw.variant.trim().length > 0
        ? raw.variant.trim()
        : undefined
    return {
      providerID: raw.providerID.trim(),
      id: raw.id.trim(),
      ...(variant ? { variant } : {}),
    }
  }
  throw new Error("Invalid model reference. Expected 'providerID/modelId'.")
}

function projectLocation(
  location: PluginContextLike["location"],
): LocationPublicRef | undefined {
  if (!location || typeof location.directory !== "string" || location.directory.length === 0) {
    return undefined
  }
  const workspaceID =
    typeof location.workspaceID === "string" && location.workspaceID.length > 0
      ? location.workspaceID
      : undefined
  return {
    directory: location.directory,
    ...(workspaceID ? { workspaceID } : {}),
  }
}

function buildPhasePermissions(
  allowedTools: readonly ("websearch" | "webfetch")[],
): PermissionRuleLike[] {
  const rules: PermissionRuleLike[] = [
    { action: "*", resource: "*", effect: "deny" },
  ]
  for (const tool of allowedTools) {
    rules.push({ action: tool, resource: "*", effect: "allow" })
  }
  return rules
}

function normalizeMessages(
  raw: SessionMessageLike[] | { messages?: SessionMessageLike[] } | undefined,
): SessionMessageLike[] {
  if (Array.isArray(raw)) return raw
  if (raw && Array.isArray(raw.messages)) return raw.messages
  return []
}

function findLastAssistantMessage(
  messages: SessionMessageLike[],
): SessionMessageLike | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (!msg || typeof msg !== "object") continue
    if (msg.type === "assistant" || msg.role === "assistant") {
      return msg
    }
  }
  return undefined
}

function extractAssistantText(msg: SessionMessageLike): string {
  if (typeof msg.content === "string") return msg.content
  const parts = Array.isArray(msg.content)
    ? msg.content
    : Array.isArray(msg.parts)
      ? msg.parts
      : []
  return parts
    .filter(
      (part) =>
        part &&
        typeof part === "object" &&
        (part.type === "text" || part.type === undefined) &&
        typeof part.text === "string",
    )
    .map((part) => part.text as string)
    .join("\n")
}

function hasAssistantError(msg: SessionMessageLike, text: string): boolean {
  if (msg.error) return true
  if ("error" in msg && msg.error !== undefined && msg.error !== null && msg.error !== false) {
    if (!text.trim()) return true
    const parsed = extractJsonFromText(text)
    if (!parsed.ok) return true
  }
  return false
}

function tryParseAndValidate<T>(
  text: string,
  schema: Record<string, unknown>,
): { ok: true; value: T } | { ok: false; errors: string[] } {
  const extracted = extractJsonFromText(text)
  if (!extracted.ok) {
    return { ok: false, errors: [extracted.error] }
  }
  return validateJsonSchema<T>(extracted.value, schema)
}

export function createOpenCodeWorkerRunner(
  ctx: PluginContextLike,
  opts: WorkerRunnerOptions = {},
): AgentRunner {
  const callerSessionID =
    typeof opts.callerSessionID === "string" && opts.callerSessionID.trim().length > 0
      ? opts.callerSessionID.trim()
      : undefined
  const configuredWorkerModel = parseModelRef(opts.workerModel)
  const configuredSynthesisModel = parseModelRef(opts.synthesisModel)
  const keepSessions = opts.keepSessions === true

  let cachedDefaultModelPromise: Promise<ModelRef | undefined> | undefined

  const resolveDefaultModel = (): Promise<ModelRef | undefined> => {
    if (!cachedDefaultModelPromise) {
      cachedDefaultModelPromise = (async () => {
        if (callerSessionID && typeof ctx.session?.get === "function") {
          try {
            const session = await ctx.session.get({ sessionID: callerSessionID })
            if (isValidModelRefObject(session?.model)) {
              return parseModelRef(session.model)
            }
          } catch {
            // Fall through to ctx.model.default()
          }
        }
        if (typeof ctx.model?.default === "function") {
          try {
            const def = await ctx.model.default()
            if (isValidModelRefObject(def)) {
              return parseModelRef(def)
            }
          } catch {
            // Fall through to server default
          }
        }
        return undefined
      })()
    }
    return cachedDefaultModelPromise
  }

  return async function runWorker<T>(
    prompt: string,
    options: AgentRunOptions<T>,
  ): Promise<T | null> {
    const { signal } = options
    if (signal?.aborted) {
      throw createAbortError(signal.reason)
    }

    const agent =
      options.allowedTools.length === 0 ? "deep-research/reasoner" : "deep-research/worker"
    const phaseModel =
      options.phase === "Scope" || options.phase === "Synthesize"
        ? configuredSynthesisModel
        : configuredWorkerModel
    const explicitModel = options.model ? parseModelRef(options.model) : undefined
    const model = explicitModel ?? phaseModel ?? (await resolveDefaultModel())

    if (signal?.aborted) {
      throw createAbortError(signal.reason)
    }

    const location = projectLocation(ctx.location)
    const permissions = buildPhasePermissions(options.allowedTools)

    const createInput = {
      title: `[deep-research] ${options.label}`,
      agent,
      ...(model ? { model } : {}),
      ...(location ? { location } : {}),
      permissions,
    }

    let created: SessionInfoLike | undefined
    try {
      if (!signal) {
        created = await ctx.session.create(createInput)
      } else {
        const createPromise = Promise.resolve(ctx.session.create(createInput))
        let onAbort: (() => void) | undefined
        const abortPromise = new Promise<"aborted">((resolve) => {
          onAbort = () => resolve("aborted")
          if (signal.aborted) {
            resolve("aborted")
          } else {
            signal.addEventListener("abort", onAbort, { once: true })
          }
        })
        try {
          const raced = await Promise.race([createPromise, abortPromise])
          if (raced === "aborted") {
            const lateCleanup = createPromise.then((late) => {
              const lateID = late?.id
              if (
                typeof lateID === "string" &&
                lateID.length > 0 &&
                typeof ctx.session.remove === "function"
              ) {
                return Promise.resolve(ctx.session.remove({ sessionID: lateID })).catch(() => {})
              }
              return undefined
            })
            lateCleanup.catch(() => {})
            throw createAbortError(signal.reason)
          }
          created = raced
        } finally {
          if (onAbort) signal.removeEventListener("abort", onAbort)
        }
      }
    } catch (err) {
      if (signal?.aborted) throw createAbortError(signal.reason)
      throw err
    }

    const sessionID = created?.id
    if (typeof sessionID !== "string" || sessionID.length === 0) {
      if (signal?.aborted) throw createAbortError(signal.reason)
      return null
    }

    const waitWithAbort = async (): Promise<void> => {
      if (signal?.aborted) {
        throw createAbortError(signal.reason)
      }
      let rejectAbort!: (reason: Error) => void
      const abortPromise = new Promise<never>((_resolve, reject) => {
        rejectAbort = reject
      })
      const onAbort = (): void => {
        Promise.resolve(ctx.session.interrupt({ sessionID })).catch(() => {})
        rejectAbort(createAbortError(signal?.reason))
      }
      signal?.addEventListener("abort", onAbort, { once: true })
      try {
        await Promise.race([Promise.resolve(ctx.session.wait({ sessionID })), abortPromise])
      } finally {
        signal?.removeEventListener("abort", onAbort)
      }
      if (signal?.aborted) {
        throw createAbortError(signal.reason)
      }
    }

    try {
      if (signal?.aborted) {
        throw createAbortError(signal.reason)
      }

      await ctx.session.prompt({ sessionID, text: prompt })
      await waitWithAbort()

      const firstContext = normalizeMessages(await ctx.session.context({ sessionID }))
      if (signal?.aborted) {
        throw createAbortError(signal.reason)
      }

      const firstAssistant = findLastAssistantMessage(firstContext)
      if (!firstAssistant) return null

      const firstText = extractAssistantText(firstAssistant)
      if (hasAssistantError(firstAssistant, firstText)) {
        return null
      }

      const firstAttempt = tryParseAndValidate<T>(firstText, options.schema)
      if (firstAttempt.ok) {
        return firstAttempt.value
      }

      if (signal?.aborted) {
        throw createAbortError(signal.reason)
      }

      const repairPrompt = buildJsonRepairPrompt(
        options.schemaName,
        options.schema,
        firstAttempt.errors,
        firstText,
      )
      await ctx.session.prompt({ sessionID, text: repairPrompt })
      await waitWithAbort()

      const repairContext = normalizeMessages(await ctx.session.context({ sessionID }))
      if (signal?.aborted) {
        throw createAbortError(signal.reason)
      }

      const repairAssistant = findLastAssistantMessage(repairContext)
      if (!repairAssistant) return null

      const repairText = extractAssistantText(repairAssistant)
      if (hasAssistantError(repairAssistant, repairText)) {
        return null
      }

      const secondAttempt = tryParseAndValidate<T>(repairText, options.schema)
      return secondAttempt.ok ? secondAttempt.value : null
    } catch (err) {
      if (signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
        throw createAbortError(signal?.aborted ? signal.reason : err)
      }
      return null
    } finally {
      if (!keepSessions) {
        await Promise.resolve(ctx.session.remove({ sessionID })).catch(() => {})
      }
    }
  }
}
