import assert from "node:assert/strict"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import plugin, {
  checkOpencodeVersion,
  loadSkillDefinition,
  parseSkillMarkdown,
  persistenceRemediation,
  renderSavedArtifactsSection,
} from "../plugins/deep-research/index.ts"
import { RunStoreError } from "../plugins/deep-research/run-store.ts"
import { SCOPE_SCHEMA, VERDICT_SCHEMA } from "../plugins/deep-research/schemas.ts"
import {
  createOpenCodeWorkerRunner,
  parseModelRef,
} from "../plugins/deep-research/worker.ts"

function createMockSessionHarness(responder) {
  let seq = 0
  const calls = {
    gets: [],
    creates: [],
    prompts: [],
    waits: [],
    contexts: [],
    interrupts: [],
    removes: [],
  }
  const sessions = new Map()

  const ctx = {
    app: { version: "2.6.7" },
    location: { directory: "/tmp/mock-workspace", workspaceID: "ws-1" },
    model: {
      default: async () => ({ providerID: "fallback", id: "default-model" }),
    },
    session: {
      async get({ sessionID }) {
        calls.gets.push(sessionID)
        if (responder.callerSession && sessionID === responder.callerSession.id) {
          return responder.callerSession
        }
        return sessions.get(sessionID)
      },
      async create(input) {
        if (responder.onCreate) {
          await responder.onCreate(input, calls)
        }
        const id = `sess-${++seq}`
        const info = { id, ...input, messages: [] }
        sessions.set(id, info)
        calls.creates.push({ id, input })
        return { id, agent: input.agent, model: input.model }
      },
      async prompt(input) {
        calls.prompts.push(input)
        const sess = sessions.get(input.sessionID)
        const turnIndex = calls.prompts.filter((p) => p.sessionID === input.sessionID).length
        const reply = await responder.onPrompt(input, turnIndex, sess)
        if (sess && reply) {
          sess.messages.push(reply)
        }
      },
      async wait({ sessionID }) {
        calls.waits.push(sessionID)
        if (responder.onWait) {
          await responder.onWait(sessionID)
        }
      },
      async context({ sessionID }) {
        calls.contexts.push(sessionID)
        const sess = sessions.get(sessionID)
        return sess ? [...sess.messages] : []
      },
      async interrupt({ sessionID }) {
        calls.interrupts.push(sessionID)
      },
      async remove({ sessionID }) {
        calls.removes.push(sessionID)
        sessions.delete(sessionID)
      },
    },
  }

  return { ctx, calls, sessions }
}

function extractArtifactPath(content, field) {
  const prefix = `- **${field}:** `
  const line = content.split("\n").find((l) => l.startsWith(prefix))
  assert.ok(line, `expected ${field} line`)
  const raw = line.slice(prefix.length)
  const match = /^(`+)(?: |)([\s\S]*?)(?: |)\1$/.exec(raw)
  return match ? match[2] : raw
}

test("parseModelRef parses valid provider/model strings and objects and rejects invalid refs", () => {
  assert.equal(parseModelRef(undefined), undefined)
  assert.deepEqual(parseModelRef("openai/gpt-4o"), {
    providerID: "openai",
    id: "gpt-4o",
  })
  assert.deepEqual(parseModelRef("openrouter/anthropic/claude-3.5-sonnet"), {
    providerID: "openrouter",
    id: "anthropic/claude-3.5-sonnet",
  })
  assert.deepEqual(
    parseModelRef({ providerID: "anthropic", id: "claude-sonnet", variant: "high" }),
    { providerID: "anthropic", id: "claude-sonnet", variant: "high" },
  )

  for (const bad of ["gpt-4o", "/id", "openai/", "", "   ", { providerID: "", id: "x" }]) {
    assert.throws(() => parseModelRef(bad), /Invalid model reference/)
  }
})

test("createOpenCodeWorkerRunner manages ephemeral sessions without parentID, projects Location.PublicRef, and narrows permissions", async () => {
  const { ctx, calls } = createMockSessionHarness({
    callerSession: {
      id: "caller-1",
      model: { providerID: "anthropic", id: "claude-3-7-sonnet" },
    },
    onPrompt: async (_input, _turn) => ({
      type: "assistant",
      content: [
        {
          type: "text",
          text: JSON.stringify({
            angles: [
              { label: "A", query: "q1" },
              { label: "B", query: "q2" },
              { label: "C", query: "q3" },
            ],
          }),
        },
      ],
    }),
  })

  const runner = createOpenCodeWorkerRunner(ctx, { callerSessionID: "caller-1" })

  const scope = await runner("scope prompt", {
    label: "Scope",
    phase: "Scope",
    schemaName: "SCOPE_SCHEMA",
    schema: SCOPE_SCHEMA,
    allowedTools: [],
  })

  assert.equal(scope?.angles.length, 3)
  assert.equal(calls.creates.length, 1)
  const createInput = calls.creates[0].input
  assert.equal("parentID" in createInput, false)
  assert.equal(createInput.agent, "deep-research/reasoner")
  assert.deepEqual(createInput.location, {
    directory: "/tmp/mock-workspace",
    workspaceID: "ws-1",
  })
  assert.deepEqual(createInput.permissions, [
    { action: "*", resource: "*", effect: "deny" },
  ])
  assert.deepEqual(createInput.model, {
    providerID: "anthropic",
    id: "claude-3-7-sonnet",
  })
  assert.deepEqual(calls.removes, ["sess-1"])

  // Second call with websearch only: omits workspaceID when undefined and caches caller model lookup
  delete ctx.location.workspaceID
  const runner2 = runner
  await runner2("verify prompt", {
    label: "Verify #1.1",
    phase: "Verify",
    schemaName: "VERDICT_SCHEMA",
    schema: VERDICT_SCHEMA,
    allowedTools: ["websearch"],
  }).catch(() => null)

  assert.equal(calls.gets.length, 1, "callerSessionID model lookup must be cached once per runner")
  assert.equal(calls.creates[1].input.agent, "deep-research/worker")
  assert.deepEqual(calls.creates[1].input.location, {
    directory: "/tmp/mock-workspace",
  })
  assert.deepEqual(calls.creates[1].input.permissions, [
    { action: "*", resource: "*", effect: "deny" },
    { action: "websearch", resource: "*", effect: "allow" },
  ])
  assert.deepEqual(calls.removes, ["sess-1", "sess-2"])
})

test("createOpenCodeWorkerRunner caches caller model lookup across concurrent calls and supports keepSessions", async () => {
  const { ctx, calls } = createMockSessionHarness({
    callerSession: {
      id: "caller-concurrent",
      model: { providerID: "openai", id: "gpt-4.1" },
    },
    onPrompt: async () => ({
      type: "assistant",
      content: JSON.stringify({
        refuted: false,
        evidence: "Verified in docs.",
        confidence: "high",
      }),
    }),
  })

  const runner = createOpenCodeWorkerRunner(ctx, {
    callerSessionID: "caller-concurrent",
    keepSessions: true,
  })

  const results = await Promise.all([
    runner("p1", {
      label: "V1",
      phase: "Verify",
      schemaName: "VERDICT_SCHEMA",
      schema: VERDICT_SCHEMA,
      allowedTools: ["websearch"],
    }),
    runner("p2", {
      label: "V2",
      phase: "Verify",
      schemaName: "VERDICT_SCHEMA",
      schema: VERDICT_SCHEMA,
      allowedTools: ["websearch"],
    }),
  ])

  assert.equal(results.length, 2)
  assert.equal(results[0]?.confidence, "high")
  assert.equal(calls.gets.length, 1)
  assert.equal(calls.removes.length, 0, "keepSessions=true preserves ephemeral sessions")
})

test("createOpenCodeWorkerRunner fast-fails on msg.error without sending repair prompt", async () => {
  const { ctx, calls } = createMockSessionHarness({
    onPrompt: async () => ({
      type: "assistant",
      error: { name: "RateLimitError", message: "429 Too Many Requests" },
      content: [{ type: "text", text: "rate limited" }],
    }),
  })

  const runner = createOpenCodeWorkerRunner(ctx)
  const result = await runner("verify", {
    label: "Verify #1",
    phase: "Verify",
    schemaName: "VERDICT_SCHEMA",
    schema: VERDICT_SCHEMA,
    allowedTools: ["websearch"],
  })

  assert.equal(result, null)
  assert.equal(calls.prompts.length, 1, "must NOT send buildJsonRepairPrompt on msg.error")
  assert.deepEqual(calls.removes, ["sess-1"])
})

test("createOpenCodeWorkerRunner performs at most 1 JSON repair turn and returns null if still invalid", async () => {
  const { ctx, calls } = createMockSessionHarness({
    onPrompt: async (_input, turn) => {
      if (turn === 1) {
        return {
          type: "assistant",
          content: [{ type: "text", text: "not valid json" }],
        }
      }
      return {
        type: "assistant",
        content: [
          {
            type: "text",
            text: JSON.stringify({
              refuted: true,
              evidence: "Contradicted by official spec.",
              confidence: "high",
            }),
          },
        ],
      }
    },
  })

  const runner = createOpenCodeWorkerRunner(ctx)
  const repaired = await runner("verify", {
    label: "Verify repair",
    phase: "Verify",
    schemaName: "VERDICT_SCHEMA",
    schema: VERDICT_SCHEMA,
    allowedTools: ["websearch"],
  })

  assert.deepEqual(repaired, {
    refuted: true,
    evidence: "Contradicted by official spec.",
    confidence: "high",
  })
  assert.equal(calls.prompts.length, 2)
  assert.match(calls.prompts[1].text, /VERDICT_SCHEMA/)

  // Still invalid after 1 repair turn -> returns null after 2 prompts total
  const failing = createMockSessionHarness({
    onPrompt: async () => ({
      type: "assistant",
      content: [{ type: "text", text: "{still invalid" }],
    }),
  })
  const failRunner = createOpenCodeWorkerRunner(failing.ctx)
  const failedResult = await failRunner("verify", {
    label: "Verify fail",
    phase: "Verify",
    schemaName: "VERDICT_SCHEMA",
    schema: VERDICT_SCHEMA,
    allowedTools: ["websearch"],
  })
  assert.equal(failedResult, null)
  assert.equal(failing.calls.prompts.length, 2)
  assert.deepEqual(failing.calls.removes, ["sess-1"])
})

test("createOpenCodeWorkerRunner handles AbortSignal before create, during create, and while wait() is pending", async () => {
  // 1. Pre-aborted signal before create
  const pre = createMockSessionHarness({ onPrompt: async () => ({}) })
  const preRunner = createOpenCodeWorkerRunner(pre.ctx)
  const preAc = new AbortController()
  preAc.abort("cancelled early")
  await assert.rejects(
    preRunner("p", {
      label: "Scope",
      phase: "Scope",
      schemaName: "SCOPE_SCHEMA",
      schema: SCOPE_SCHEMA,
      allowedTools: [],
      signal: preAc.signal,
    }),
    (err) => err?.name === "AbortError",
  )
  assert.equal(pre.calls.creates.length, 0)

  // 2. Aborted during create -> skips prompt, cleans up session, throws AbortError
  const duringCreateAc = new AbortController()
  const duringCreate = createMockSessionHarness({
    onCreate: async () => {
      duringCreateAc.abort("abort in create")
    },
    onPrompt: async () => ({}),
  })
  const duringCreateRunner = createOpenCodeWorkerRunner(duringCreate.ctx)
  await assert.rejects(
    duringCreateRunner("p", {
      label: "Scope",
      phase: "Scope",
      schemaName: "SCOPE_SCHEMA",
      schema: SCOPE_SCHEMA,
      allowedTools: [],
      signal: duringCreateAc.signal,
    }),
    (err) => err?.name === "AbortError",
  )
  assert.equal(duringCreate.calls.prompts.length, 0)
  assert.deepEqual(duringCreate.calls.removes, ["sess-1"])

  // 3. Aborted while wait() hangs -> interrupts session, resolves race immediately, removes session, throws AbortError
  const waitAc = new AbortController()
  const inWait = createMockSessionHarness({
    onPrompt: async () => ({
      type: "assistant",
      content: [{ type: "text", text: "{}" }],
    }),
    onWait: () =>
      new Promise((_resolve) => {
        setTimeout(() => waitAc.abort("user aborted"), 10)
      }),
  })
  const inWaitRunner = createOpenCodeWorkerRunner(inWait.ctx)
  await assert.rejects(
    inWaitRunner("p", {
      label: "Verify",
      phase: "Verify",
      schemaName: "VERDICT_SCHEMA",
      schema: VERDICT_SCHEMA,
      allowedTools: ["websearch"],
      signal: waitAc.signal,
    }),
    (err) => err?.name === "AbortError",
  )
  assert.deepEqual(inWait.calls.interrupts, ["sess-1"])
  assert.deepEqual(inWait.calls.removes, ["sess-1"])
})

test("createOpenCodeWorkerRunner aborts promptly while session.create hangs and removes the late session", async () => {
  let resolveCreate
  let promptCalls = 0
  const removed = []
  const ac = new AbortController()
  const ctx = {
    location: { directory: "/tmp/mock-workspace" },
    model: { default: async () => ({ providerID: "fallback", id: "default-model" }) },
    session: {
      create: () =>
        new Promise((resolve) => {
          resolveCreate = resolve
        }),
      prompt: async () => {
        promptCalls++
      },
      wait: async () => {},
      context: async () => [],
      interrupt: async () => {},
      remove: async ({ sessionID }) => {
        removed.push(sessionID)
      },
    },
  }
  const runner = createOpenCodeWorkerRunner(ctx)
  const pending = runner("p", {
    label: "Scope",
    phase: "Scope",
    schemaName: "SCOPE_SCHEMA",
    schema: SCOPE_SCHEMA,
    allowedTools: [],
    signal: ac.signal,
  })
  const outcome = pending.then(
    () => "resolved",
    (err) => err?.name,
  )
  await new Promise((resolve) => setTimeout(resolve, 10))
  ac.abort("stuck create")
  const raced = await Promise.race([
    outcome,
    new Promise((resolve) => setTimeout(() => resolve("timeout"), 100)),
  ])
  assert.equal(raced, "AbortError")
  resolveCreate({ id: "sess-late" })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(promptCalls, 0)
  assert.deepEqual(removed, ["sess-late"])
})

test("plugin setup respects OPENCODE_DEEP_RESEARCH_DISABLED and version check warnings", async () => {
  const prev = process.env.OPENCODE_DEEP_RESEARCH_DISABLED
  try {
    process.env.OPENCODE_DEEP_RESEARCH_DISABLED = "true"
    let touched = false
    await plugin.setup({
      app: { version: "2.6.7" },
      agent: { transform: () => { touched = true } },
      skill: { transform: () => { touched = true } },
      tool: { transform: () => { touched = true } },
      command: { transform: () => { touched = true } },
      session: {},
    })
    assert.equal(touched, false)
  } finally {
    if (prev === undefined) delete process.env.OPENCODE_DEEP_RESEARCH_DISABLED
    else process.env.OPENCODE_DEEP_RESEARCH_DISABLED = prev
  }

  assert.equal(checkOpencodeVersion("2.6.7").ok, true)
  assert.equal(checkOpencodeVersion("2.5.0").ok, false)
  assert.equal(checkOpencodeVersion(undefined).ok, false)
})

test("parseSkillMarkdown handles LF and CRLF and loadSkillDefinition handles missing SKILL.md gracefully", () => {
  const lf = parseSkillMarkdown("---\nname: deep-research\ndescription: \"Desc LF\"\n---\nBody line 1\n")
  assert.equal(lf.name, "deep-research")
  assert.equal(lf.description, "Desc LF")
  assert.equal(lf.content, "Body line 1")

  const crlf = parseSkillMarkdown("---\r\nname: deep-research\r\ndescription: 'Desc CRLF'\r\n---\r\nBody CRLF\r\n")
  assert.equal(crlf.name, "deep-research")
  assert.equal(crlf.description, "Desc CRLF")
  assert.equal(crlf.content, "Body CRLF")

  const origWarn = console.warn
  const warnings = []
  console.warn = (...args) => warnings.push(args.join(" "))
  try {
    const missing = loadSkillDefinition("/nonexistent/path/to/SKILL.md")
    assert.equal(missing, null)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /Could not load skill/)
  } finally {
    console.warn = origWarn
  }
})

test("plugin setup registers agents (replacing permissions), skill, deep_research tool, /deep-research command, and runs end-to-end", async () => {
  const agents = new Map([
    [
      "deep-research/worker",
      {
        id: "deep-research/worker",
        permissions: [{ action: "*", resource: "*", effect: "allow" }],
      },
    ],
  ])
  const skills = []
  const namespaces = []
  const tools = new Map()
  const commands = new Map()
  const commandPrompts = []

  const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), "deep-research-plugin-test-")))
  const workspaceDir = join(tmpRoot, "repo")
  mkdirSync(workspaceDir, { recursive: true })
  const xdgDir = join(tmpRoot, "xdg")
  const prevXdg = process.env.XDG_DATA_HOME
  const prevAllowInsideRepo = process.env.OPENCODE_DEEP_RESEARCH_ALLOW_INSIDE_REPO

  const { ctx, calls } = createMockSessionHarness({
    callerSession: {
      id: "root-session-1",
      model: { providerID: "openai", id: "gpt-4o" },
    },
    onPrompt: async (input) => {
      if (input.sessionID === "root-session-1") {
        commandPrompts.push(input)
        return null
      }
      if (input.text.includes("SCOPE_SCHEMA")) {
        return {
          type: "assistant",
          content: JSON.stringify({
            angles: [
              { label: "Primary", query: "primary docs" },
              { label: "Benchmarks", query: "benchmarks" },
              { label: "Limitations", query: "limitations" },
            ],
          }),
        }
      }
      if (input.text.includes("SEARCH_SCHEMA")) {
        return {
          type: "assistant",
          content: JSON.stringify({
            results: [
              {
                url: "https://example.org/doc",
                title: "Example Doc",
                snippet: "Primary documentation",
                relevance: "high",
              },
            ],
          }),
        }
      }
      if (input.text.includes("EXTRACT_SCHEMA")) {
        return {
          type: "assistant",
          content: JSON.stringify({
            sourceQuality: "primary",
            claims: [
              {
                claim: "Protocol X guarantees linearizable reads.",
                quote: "All reads are served from a linearizable leader.",
                importance: "central",
              },
            ],
          }),
        }
      }
      if (input.text.includes("VERDICT_SCHEMA")) {
        return {
          type: "assistant",
          content: JSON.stringify({
            refuted: false,
            evidence: "Confirmed in primary specification.",
            confidence: "high",
          }),
        }
      }
      if (input.text.includes("REPORT_SCHEMA")) {
        return {
          type: "assistant",
          content: JSON.stringify({
            summary: "Protocol X provides linearizable reads.",
            findings: [
              {
                claim: "Protocol X guarantees linearizable reads.",
                confidence: "high",
                sources: ["https://example.org/doc"],
                evidence: "Confirmed 3-0 across independent verifiers.",
                vote: "3-0",
              },
            ],
            caveats: "Limited to single-region benchmarks.",
            openQuestions: ["How does latency behave across regions?"],
          }),
        }
      }
      return null
    },
  })

  ctx.location = { directory: workspaceDir }
  ctx.agent = {
    async transform(fn) {
      await fn({
        update(id, mutator) {
          const entry = agents.get(id) ?? {
            id,
            permissions: [{ action: "*", resource: "*", effect: "allow" }],
          }
          mutator(entry)
          agents.set(id, entry)
        },
      })
    },
  }
  ctx.skill = {
    async transform(fn) {
      await fn({
        add(skill) {
          skills.push(skill)
        },
      })
    },
  }
  ctx.tool = {
    async transform(fn) {
      await fn({
        namespace(ns) {
          namespaces.push(ns)
        },
        add(tool) {
          tools.set(tool.name, tool)
        },
      })
    },
  }
  ctx.command = {
    async transform(fn) {
      await fn({
        add(cmd) {
          commands.set(cmd.name, cmd)
        },
      })
    },
  }

  try {
    process.env.XDG_DATA_HOME = xdgDir
    await plugin.setup(ctx)

    // Verify agents
    const workerAgent = agents.get("deep-research/worker")
    assert.equal(workerAgent.mode, "subagent")
    assert.equal(workerAgent.hidden, true)
    assert.deepEqual(workerAgent.permissions, [
      { action: "*", resource: "*", effect: "deny" },
      { action: "websearch", resource: "*", effect: "allow" },
      { action: "webfetch", resource: "*", effect: "allow" },
    ])

    const reasonerAgent = agents.get("deep-research/reasoner")
    assert.equal(reasonerAgent.mode, "subagent")
    assert.equal(reasonerAgent.hidden, true)
    assert.deepEqual(reasonerAgent.permissions, [
      { action: "*", resource: "*", effect: "deny" },
    ])

    // Verify skill
    assert.equal(skills.length, 1)
    assert.equal(skills[0].id, "deep-research")
    assert.equal(skills[0].name, "deep-research")
    assert.ok(skills[0].content.length > 0)

    // Verify tool registration (no options.namespace, codemode pinned, strictInput)
    assert.deepEqual(
      namespaces.map((n) => n.name),
      ["deep-research"],
    )
    const tool = tools.get("deep_research")
    assert.ok(tool)
    assert.equal(tool.options?.namespace, undefined)
    assert.deepEqual(tool.options?.codemode, { pinned: true })

    // Strict input rejects unknown properties and missing question
    const std = tool.input["~standard"]
    assert.ok("issues" in std.validate({ question: "ok", extraKey: 1 }))
    assert.ok("issues" in std.validate({}))

    // Verify /deep-research command + skill deduplication
    const cmd = commands.get("deep-research")
    assert.ok(cmd)
    await cmd.execute({
      sessionID: "root-session-1",
      prompt: {
        text: "What is Protocol X?",
        skills: [{ id: "deep-research" }, { id: "other" }],
      },
      delivery: "async",
    })
    await cmd.execute({
      sessionID: "root-session-1",
      prompt: { text: "" },
    })
    assert.equal(commandPrompts.length, 2)
    assert.deepEqual(commandPrompts[0].skills, [
      { id: "deep-research" },
      { id: "other" },
    ])
    assert.match(commandPrompts[0].text, /deep_research/)
    assert.deepEqual(commandPrompts[1].skills, [{ id: "deep-research" }])
    assert.match(commandPrompts[1].text, /Ask the user/)

    // Upfront validations before creating worker sessions
    const createsBefore = calls.creates.length
    const emptyRes = await tool.execute({ question: "   " }, { sessionID: "root-session-1" })
    assert.deepEqual(Object.keys(emptyRes), ["content"])
    assert.match(emptyRes.content, /^Error:/)

    const badVotes = await tool.execute(
      { question: "valid", votesPerClaim: 2, refutationsRequired: 3 },
      { sessionID: "root-session-1" },
    )
    assert.match(badVotes.content, /refutationsRequired/)

    const badModel = await tool.execute(
      { question: "valid", workerModel: "no-slash" },
      { sessionID: "root-session-1" },
    )
    assert.match(badModel.content, /Invalid model reference/)
    assert.equal(calls.creates.length, createsBefore, "no sessions created on invalid config")

    // Happy path with progress streaming & XDG persistence
    const progressEvents = []
    const res = await tool.execute(
      { question: "How does Protocol X work?", depth: "quick" },
      {
        sessionID: "root-session-1",
        progress(ev) {
          progressEvents.push(ev)
        },
      },
    )

    assert.deepEqual(Object.keys(res), ["content"])
    assert.match(res.content, /Protocol X provides linearizable reads/)
    assert.match(res.content, /Saved Artifacts/)
    assert.match(res.content, /\*\*Persisted:\*\* yes/)
    assert.ok(progressEvents.some((e) => e.phase === "Scope"))
    assert.ok(progressEvents.some((e) => e.phase === "Verify"))
    assert.ok(progressEvents.some((e) => e.phase === "Synthesize"))

    const reportPath = extractArtifactPath(res.content, "Report Markdown")
    assert.equal(existsSync(reportPath), true)
    assert.match(readFileSync(reportPath, "utf8"), /# Deep Research Report/)

    // Persistence refusal reports a structured failing outcome with remediation
    delete process.env.OPENCODE_DEEP_RESEARCH_ALLOW_INSIDE_REPO
    mkdirSync(join(workspaceDir, ".git"), { recursive: true })
    const insideWorkspaceXdg = join(workspaceDir, "xdg")
    process.env.XDG_DATA_HOME = insideWorkspaceXdg
    const refusedRes = await tool.execute(
      { question: "How does Protocol X work?", depth: "quick" },
      { sessionID: "root-session-1" },
    )
    assert.deepEqual(Object.keys(refusedRes), ["content"])
    assert.match(refusedRes.content, /Protocol X provides linearizable reads/)
    assert.match(refusedRes.content, /## Saved Artifacts/)
    assert.match(refusedRes.content, /\*\*Persisted:\*\* no/)
    assert.match(refusedRes.content, /\*\*Reason:\*\*.*inside the target repository/)
    assert.ok(
      refusedRes.content.includes(
        `- **Attempted Data Directory:** \`${join(
          realpathSync(workspaceDir),
          "xdg",
          "opencode",
          "deep-research",
        )}\``,
      ),
    )
    assert.ok(
      refusedRes.content.includes(
        `- **Repository Root:** \`${realpathSync(workspaceDir)}\``,
      ),
    )
    assert.match(
      refusedRes.content,
      /\*\*Remediation:\*\*.*XDG_DATA_HOME.*OPENCODE_DEEP_RESEARCH_ALLOW_INSIDE_REPO=1/,
    )
    assert.doesNotMatch(refusedRes.content, /Could not persist/)
    assert.equal(existsSync(insideWorkspaceXdg), false)

    // Explicit env override allows persistence inside the repository
    process.env.OPENCODE_DEEP_RESEARCH_ALLOW_INSIDE_REPO = "1"
    const overrideRes = await tool.execute(
      { question: "How does Protocol X work?", depth: "quick" },
      { sessionID: "root-session-1" },
    )
    assert.match(overrideRes.content, /\*\*Persisted:\*\* yes/)
    const overridePath = extractArtifactPath(overrideRes.content, "Report Markdown")
    assert.equal(existsSync(overridePath), true)
    assert.ok(
      overridePath.startsWith(
        join(insideWorkspaceXdg, "opencode", "deep-research", "runs"),
      ),
    )

    // Non-repository persistence failures use the same structured section
    if (prevAllowInsideRepo === undefined) delete process.env.OPENCODE_DEEP_RESEARCH_ALLOW_INSIDE_REPO
    else process.env.OPENCODE_DEEP_RESEARCH_ALLOW_INSIDE_REPO = prevAllowInsideRepo
    const symlinkTarget = join(tmpRoot, "symlink-target")
    const poisonedXdg = join(tmpRoot, "poisoned-xdg")
    mkdirSync(symlinkTarget, { recursive: true })
    mkdirSync(poisonedXdg, { recursive: true })
    symlinkSync(symlinkTarget, join(poisonedXdg, "opencode"))
    process.env.XDG_DATA_HOME = poisonedXdg
    const symlinkRefusedRes = await tool.execute(
      { question: "How does Protocol X work?", depth: "quick" },
      { sessionID: "root-session-1" },
    )
    assert.match(symlinkRefusedRes.content, /## Saved Artifacts/)
    assert.match(symlinkRefusedRes.content, /\*\*Persisted:\*\* no/)
    assert.match(symlinkRefusedRes.content, /\*\*Reason:\*\*.*symlink/)
    assert.match(symlinkRefusedRes.content, /\*\*Remediation:\*\*.*XDG_DATA_HOME/)
    assert.doesNotMatch(symlinkRefusedRes.content, /\*\*Attempted Data Directory:\*\*/)
    process.env.XDG_DATA_HOME = xdgDir

    // saveReport: false skips persistence
    const noSaveRes = await tool.execute(
      { question: "No save test", depth: "quick", saveReport: false },
      { sessionID: "root-session-1" },
    )
    assert.doesNotMatch(noSaveRes.content, /Saved Artifacts/)

    // Engine error returns concise error text in { content } without crashing
    let failScope = true
    const origPrompt = ctx.session.prompt
    ctx.session.prompt = async (input) => {
      if (failScope && input.text.includes("SCOPE_SCHEMA")) {
        return origPrompt({ ...input, text: "__FORCE_NULL__" })
      }
      return origPrompt(input)
    }
    const errRes = await tool.execute(
      { question: "Will fail scope", depth: "quick" },
      { sessionID: "root-session-1" },
    )
    failScope = false
    ctx.session.prompt = origPrompt
    assert.deepEqual(Object.keys(errRes), ["content"])
    assert.match(errRes.content, /^Error: Scope agent returned no result/)
  } finally {
    if (prevXdg === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = prevXdg
    if (prevAllowInsideRepo === undefined) delete process.env.OPENCODE_DEEP_RESEARCH_ALLOW_INSIDE_REPO
    else process.env.OPENCODE_DEEP_RESEARCH_ALLOW_INSIDE_REPO = prevAllowInsideRepo
    rmSync(tmpRoot, { recursive: true, force: true })
  }
})

test("renderSavedArtifactsSection preserves filesystem characters in paths and keeps output Markdown-safe", () => {
  const oddPath = `/tmp/research"notes \u201csmart\u201d \u0060tick\u0060\n## Injected`
  const saved = renderSavedArtifactsSection({
    status: "saved",
    saved: {
      runId: "20261226-000000-abcd",
      runDir: oddPath,
      paths: {
        reportMd: `${oddPath}/REPORT.md`,
        reportJson: `${oddPath}/report.json`,
        metaJson: `${oddPath}/meta.json`,
      },
    },
  })

  assert.ok(saved.includes('research"notes'))
  assert.ok(saved.includes("\u201csmart\u201d"))
  assert.ok(saved.includes("\u0060tick\u0060"))
  assert.ok(saved.includes("\\u000a## Injected"))
  assert.equal(saved.split("\n").some((line) => line.startsWith("## Injected")), false)
  assert.equal(extractArtifactPath(saved, "Run Directory"), oddPath.replaceAll("\n", "\\u000a"))

  const refusal = new RunStoreError(
    `run-store: refused data directory "${oddPath}" located inside the target repository "${oddPath}"`,
    {
      code: "DATA_DIR_INSIDE_REPO",
      dataDir: oddPath,
      repositoryRoot: oddPath,
      sessionDir: oddPath,
    },
  )
  const failed = renderSavedArtifactsSection({
    status: "failed",
    reason: refusal.message,
    remediation: persistenceRemediation(refusal),
    dataDir: oddPath,
    repositoryRoot: oddPath,
  })

  assert.ok(failed.includes('research"notes'))
  assert.ok(failed.includes("\u201csmart\u201d"))
  assert.ok(failed.includes("\u0060tick\u0060"))
  assert.ok(failed.includes("\\u000a## Injected"))
  assert.equal(failed.split("\n").some((line) => line.startsWith("## Injected")), false)
  assert.match(
    failed,
    /\*\*Remediation:\*\*.*outside \u0060\u0060.*research"notes.*## Injected.*\u0060\u0060.*OPENCODE_DEEP_RESEARCH_ALLOW_INSIDE_REPO=1/,
  )
})
