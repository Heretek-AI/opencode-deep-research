import assert from "node:assert/strict"
import test from "node:test"
import {
  UrlDedupBudget,
  createSemaphore,
  runParallel,
  runStreamingPipeline,
} from "../plugins/deep-research/pipeline.ts"
import { MAX_FETCH } from "../plugins/deep-research/sanitize.ts"

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test("createSemaphore enforces concurrency limit and FIFO fairness", async () => {
  const sem = createSemaphore(2)
  let active = 0
  let maxActive = 0
  const order = []

  await Promise.all(
    [1, 2, 3, 4, 5].map(async (id) => {
      const release = await sem.acquire()
      try {
        active++
        maxActive = Math.max(maxActive, active)
        order.push(id)
        await delay(15)
      } finally {
        active--
        release()
      }
    }),
  )

  assert.equal(maxActive, 2)
  assert.deepEqual(order, [1, 2, 3, 4, 5])
})

test("runParallel preserves order, converts errors to null, and throws AbortError on signal abort", async () => {
  const results = await runParallel(
    [
      async () => {
        await delay(20)
        return "first"
      },
      async () => {
        throw new Error("boom")
      },
      async () => "third",
    ],
    2,
  )
  assert.deepEqual(results, ["first", null, "third"])

  const ac = new AbortController()
  const p = runParallel(
    [
      async () => {
        await delay(40)
        return "a"
      },
      async () => {
        await delay(40)
        return "b"
      },
      async () => {
        await delay(40)
        return "c"
      },
    ],
    1,
    ac.signal,
  )
  setTimeout(() => ac.abort(new Error("user cancelled")), 10)
  await assert.rejects(p, (err) => err && err.name === "AbortError")
})

test("runStreamingPipeline starts stage2 before slow stage1 siblings complete and bounds total concurrency", async () => {
  const events = []
  let active = 0
  let maxActive = 0

  const track = async (label, fn) => {
    active++
    maxActive = Math.max(maxActive, active)
    events.push(`${label}:start`)
    try {
      return await fn()
    } finally {
      events.push(`${label}:end`)
      active--
    }
  }

  const results = await runStreamingPipeline(
    ["slow", "fast", "skipped"],
    async (item) =>
      track(`stage1:${item}`, async () => {
        if (item === "slow") {
          await delay(80)
          return { item, urls: ["u1"] }
        }
        if (item === "fast") {
          await delay(10)
          return { item, urls: ["u2", "u3"] }
        }
        return null
      }),
    async (mid, runWithPermit) =>
      runParallel(
        mid.urls.map((u) => () =>
          runWithPermit(() =>
            track(`stage2:${mid.item}:${u}`, async () => {
              await delay(15)
              return `${mid.item}:${u}`
            }),
          ),
        ),
        3,
      ),
    { concurrency: 2 },
  )

  assert.equal(maxActive <= 2, true, `expected maxActive <= 2, got ${maxActive}`)
  assert.deepEqual(results, [["slow:u1"], ["fast:u2", "fast:u3"], null])

  const fastStage2Start = events.indexOf("stage2:fast:u2:start")
  const slowStage1End = events.indexOf("stage1:slow:end")
  assert.notEqual(fastStage2Start, -1)
  assert.notEqual(slowStage1End, -1)
  assert.ok(
    fastStage2Start < slowStage1End,
    `expected fast stage2 (${fastStage2Start}) to start before slow stage1 finished (${slowStage1End}); events=${events.join(", ")}`,
  )
})

test("UrlDedupBudget deduplicates across angles, caps medium/low at MAX_FETCH, and admits novel high after exhaustion", () => {
  const budget = new UrlDedupBudget()
  assert.equal(budget.remainingSlots, MAX_FETCH)

  // Fill MAX_FETCH (15) slots with medium results across 2 angles, plus 1 duplicate
  const batch1 = Array.from({ length: 10 }, (_, i) => ({
    url: `https://www.example.com/p/${i}/?utm_source=test`,
    title: `Page ${i}`,
    relevance: "medium",
  }))
  const admitted1 = budget.admit("Angle A", batch1)
  assert.equal(admitted1.length, 10)
  assert.equal(budget.remainingSlots, 5)

  const batch2 = [
    // Duplicate of Page 0 without www and with fbclid
    { url: "https://example.com/p/0?fbclid=xyz", title: "Dup Page 0", relevance: "high" },
    // 5 new medium + 2 extra medium (should drop 2) + 1 high (should bypass budget exhaustion!)
    ...Array.from({ length: 7 }, (_, i) => ({
      url: `https://example.com/q/${i}`,
      title: `Q ${i}`,
      relevance: "medium",
    })),
    { url: "https://example.com/must-fetch-high", title: "High Novel", relevance: "high" },
  ]
  const admitted2 = budget.admit("Angle B", batch2)

  // Sorted order in batch2 puts both 'high' items first:
  // 1) Page 0 duplicate -> dropped as dupe
  // 2) must-fetch-high -> admitted (remainingSlots 5 -> 4)
  // 3) q/0..q/3 -> 4 medium admitted (remainingSlots 4 -> 0)
  // 4) q/4..q/6 -> 3 medium dropped by budget!
  assert.equal(budget.dupes.length, 1)
  assert.equal(budget.dupes[0].dupOf.angle, "Angle A")
  assert.equal(budget.budgetDropped.length, 3)
  assert.equal(admitted2.length, 5)

  // Now slots === 0; novel high STILL bypasses, novel medium & low are dropped
  const batch3 = [
    { url: "https://example.com/late-low", title: "Late Low", relevance: "low" },
    { url: "https://example.com/late-medium", title: "Late Medium", relevance: "medium" },
    { url: "https://example.com/late-high", title: "Late High", relevance: "high" },
  ]
  const admitted3 = budget.admit("Angle C", batch3)
  assert.deepEqual(
    admitted3.map((x) => x.url),
    ["https://example.com/late-high"],
  )
  assert.equal(budget.budgetDropped.length, 5)
})
