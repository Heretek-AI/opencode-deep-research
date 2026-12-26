import { MAX_FETCH, normURL } from "./sanitize.ts"
import type { SearchResultItem } from "./schemas.ts"

export type Semaphore = {
  acquire: () => Promise<() => void>
}

export type RunWithPermit = <T>(fn: () => Promise<T>) => Promise<T>

export type DupeRecord = SearchResultItem & {
  angle: string
  dupOf: {
    angle: string
    title: string
  }
}

export type BudgetDroppedRecord = SearchResultItem & {
  angle: string
}

export function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === "AbortError") {
    return reason
  }
  const message =
    typeof reason === "string" && reason.length > 0
      ? reason
      : reason instanceof Error && reason.message
        ? reason.message
        : "The operation was aborted."
  const err = new Error(message)
  err.name = "AbortError"
  return err
}

export function createSemaphore(limit: number, signal?: AbortSignal): Semaphore {
  const cap = Number.isFinite(limit) ? Math.max(1, Math.trunc(limit)) : 1
  let active = 0
  const waiters: Array<() => void> = []

  const release = (): void => {
    while (waiters.length > 0) {
      const next = waiters.shift()!
      if (signal?.aborted) continue
      next()
      return
    }
    active = Math.max(0, active - 1)
  }

  const acquire = (): Promise<() => void> => {
    if (signal?.aborted) {
      return Promise.reject(createAbortError(signal.reason))
    }
    if (active < cap) {
      active++
      let released = false
      return Promise.resolve(() => {
        if (released) return
        released = true
        release()
      })
    }

    return new Promise<() => void>((resolve, reject) => {
      const onAbort = (): void => {
        const idx = waiters.indexOf(grant)
        if (idx !== -1) waiters.splice(idx, 1)
        reject(createAbortError(signal?.reason))
      }

      const grant = (): void => {
        if (signal) {
          signal.removeEventListener("abort", onAbort)
          if (signal.aborted) {
            reject(createAbortError(signal.reason))
            return
          }
        }
        let released = false
        resolve(() => {
          if (released) return
          released = true
          release()
        })
      }

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true })
      }
      waiters.push(grant)
    })
  }

  return { acquire }
}

export async function runParallel<T>(
  tasks: Array<() => Promise<T>>,
  concurrency: number,
  signal?: AbortSignal,
  semaphore?: Semaphore,
): Promise<Array<T | null>> {
  if (signal?.aborted) {
    throw createAbortError(signal.reason)
  }
  if (tasks.length === 0) return []

  const sem = semaphore ?? createSemaphore(concurrency, signal)
  const results = await Promise.all(
    tasks.map(async (task): Promise<T | null> => {
      if (signal?.aborted) return null
      let release: (() => void) | undefined
      try {
        release = await sem.acquire()
        if (signal?.aborted) return null
        return await task()
      } catch {
        return null
      } finally {
        release?.()
      }
    }),
  )

  if (signal?.aborted) {
    throw createAbortError(signal.reason)
  }

  return results
}

export async function runStreamingPipeline<In, Mid, Out>(
  items: readonly In[],
  stage1: (item: In) => Promise<Mid | null>,
  stage2: (mid: Mid, runWithPermit: RunWithPermit) => Promise<Out>,
  options: { concurrency: number; signal?: AbortSignal },
): Promise<Array<Out | null>> {
  if (options.signal?.aborted) {
    throw createAbortError(options.signal.reason)
  }
  if (items.length === 0) return []

  const semaphore = createSemaphore(options.concurrency, options.signal)
  const runWithPermit: RunWithPermit = async <T>(fn: () => Promise<T>): Promise<T> => {
    const release = await semaphore.acquire()
    try {
      return await fn()
    } finally {
      release()
    }
  }

  const results = await Promise.all(
    items.map(async (item): Promise<Out | null> => {
      if (options.signal?.aborted) return null
      let mid: Mid | null
      try {
        mid = await runWithPermit(() => stage1(item))
      } catch {
        return null
      }
      if (options.signal?.aborted) return null
      if (mid === null || mid === undefined) return null
      try {
        return await stage2(mid, runWithPermit)
      } catch {
        return null
      }
    }),
  )

  if (options.signal?.aborted) {
    throw createAbortError(options.signal.reason)
  }

  return results
}

const REL_RANK: Record<SearchResultItem["relevance"], number> = {
  high: 0,
  medium: 1,
  low: 2,
}

export class UrlDedupBudget {
  private readonly seen = new Map<string, { angle: string; title: string }>()
  private fetchSlots: number
  public readonly dupes: DupeRecord[] = []
  public readonly budgetDropped: BudgetDroppedRecord[] = []

  constructor(maxFetch = MAX_FETCH) {
    this.fetchSlots = Number.isFinite(maxFetch) ? Math.max(0, Math.trunc(maxFetch)) : MAX_FETCH
  }

  get remainingSlots(): number {
    return this.fetchSlots
  }

  admit(angleLabel: string, results: readonly SearchResultItem[]): SearchResultItem[] {
    const sorted = [...results].sort((a, b) => REL_RANK[a.relevance] - REL_RANK[b.relevance])
    return sorted.filter((r) => {
      const key = normURL(r.url)
      const existing = this.seen.get(key)
      if (existing) {
        this.dupes.push({ ...r, angle: angleLabel, dupOf: existing })
        return false
      }
      if (this.fetchSlots <= 0 && REL_RANK[r.relevance] >= 1) {
        this.budgetDropped.push({ ...r, angle: angleLabel })
        return false
      }
      this.seen.set(key, { angle: angleLabel, title: r.title })
      this.fetchSlots--
      return true
    })
  }
}
