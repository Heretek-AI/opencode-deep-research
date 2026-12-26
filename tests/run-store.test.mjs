import assert from "node:assert/strict"
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { renderMarkdownReport } from "../plugins/deep-research/report.ts"
import {
  deepResearchDataDir,
  listResearchRuns,
  resolveResearchRun,
  RunStoreError,
  saveResearchRun,
} from "../plugins/deep-research/run-store.ts"

function withTempXdg(fn) {
  const prev = process.env.XDG_DATA_HOME
  const prevAllowInsideRepo = process.env.OPENCODE_DEEP_RESEARCH_ALLOW_INSIDE_REPO
  const base = realpathSync(mkdtempSync(join(tmpdir(), "opencode-dr-test-")))
  const xdg = join(base, "xdg-data")
  mkdirSync(xdg, { recursive: true })
  process.env.XDG_DATA_HOME = xdg
  delete process.env.OPENCODE_DEEP_RESEARCH_ALLOW_INSIDE_REPO
  return Promise.resolve()
    .then(() => fn({ base, xdg }))
    .finally(() => {
      if (prev === undefined) {
        delete process.env.XDG_DATA_HOME
      } else {
        process.env.XDG_DATA_HOME = prev
      }
      if (prevAllowInsideRepo === undefined) {
        delete process.env.OPENCODE_DEEP_RESEARCH_ALLOW_INSIDE_REPO
      } else {
        process.env.OPENCODE_DEEP_RESEARCH_ALLOW_INSIDE_REPO = prevAllowInsideRepo
      }
      rmSync(base, { recursive: true, force: true })
    })
}

function sampleOutput() {
  return {
    question: "How does X work?",
    summary: "X works via Y.",
    findings: [
      {
        claim: "Primary mechanism is Y",
        confidence: "high",
        sources: ["https://example.com/paper"],
        evidence: "Confirmed in docs.",
        vote: "3-0",
      },
    ],
    caveats: "Minor caveat.",
    openQuestions: ["What about Z?"],
    refuted: [],
    unverified: [],
    sources: [
      {
        url: "https://example.com/paper",
        title: "Paper Title",
        angle: "Academic",
        sourceQuality: "primary",
        publishDate: "2026-01-10",
        claimsCount: 1,
      },
    ],
    stats: {
      angles: 3,
      sourcesFetched: 1,
      claimsExtracted: 1,
      claimsVerified: 1,
      confirmed: 1,
      killed: 0,
      unverified: 0,
      afterSynthesis: 1,
      urlDupes: 0,
      budgetDropped: 0,
      agentCalls: 6,
      durationMs: 420,
    },
  }
}

test("deepResearchDataDir rejects relative XDG_DATA_HOME and resolves absolute path", async () => {
  const prev = process.env.XDG_DATA_HOME
  try {
    process.env.XDG_DATA_HOME = "relative/xdg/path"
    assert.throws(() => deepResearchDataDir(), /must be an absolute path/)

    process.env.XDG_DATA_HOME = "/tmp/custom-xdg"
    assert.equal(deepResearchDataDir(), join("/tmp/custom-xdg", "opencode", "deep-research"))
  } finally {
    if (prev === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = prev
  }
})

test("saveResearchRun persists REPORT.md, report.json, meta.json with strict modes and resolves/lists runs", async () => {
  await withTempXdg(async ({ base, xdg }) => {
    const repoDir = join(base, "repo")
    mkdirSync(repoDir, { recursive: true })

    // Use a non-existent nested XDG_DATA_HOME to exercise segment-by-segment creation
    const nestedXdg = join(xdg, "nested", "store")
    process.env.XDG_DATA_HOME = nestedXdg

    const output = sampleOutput()
    const md = renderMarkdownReport(output, { depth: "quick", durationMs: 420 })
    const saved = saveResearchRun({
      result: output,
      markdown: md,
      meta: {
        question: output.question,
        createdAt: "2026-12-25T20:00:00.000Z",
        depth: "quick",
        config: { depth: "quick" },
        stats: output.stats,
        durationMs: 420,
      },
      rootDir: repoDir,
    })

    assert.equal(statSync(saved.runDir).mode & 0o777, 0o700)

    // Read and stat each artifact through one descriptor to avoid TOCTOU races.
    const readArtifact = (filePath) => {
      const fd = openSync(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0))
      try {
        const st = fstatSync(fd)
        assert.equal(st.isFile(), true)
        return { mode: st.mode & 0o777, content: readFileSync(fd, "utf8") }
      } finally {
        closeSync(fd)
      }
    }
    const reportMd = readArtifact(saved.paths.reportMd)
    const reportJson = readArtifact(saved.paths.reportJson)
    const metaArtifact = readArtifact(saved.paths.metaJson)
    assert.equal(reportMd.mode, 0o600)
    assert.equal(reportJson.mode, 0o600)
    assert.equal(metaArtifact.mode, 0o600)

    const savedMeta = JSON.parse(metaArtifact.content)
    assert.equal(savedMeta.runId, saved.runId)
    assert.equal(savedMeta.depth, "quick")

    const resolved = resolveResearchRun(saved.runId)
    assert.equal(resolved.runDir, saved.runDir)
    assert.equal(resolved.paths.reportMd, saved.paths.reportMd)

    const listed = listResearchRuns()
    assert.equal(listed.length, 1)
    assert.equal(listed[0].runId, saved.runId)
  })
})

test("saveResearchRun allows the standard XDG store under a non-repository session directory such as $HOME", async () => {
  await withTempXdg(async ({ base }) => {
    // Simulate a session rooted at a home directory that is not a Git repository.
    process.env.XDG_DATA_HOME = join(base, ".local", "share")
    const output = sampleOutput()
    const saved = saveResearchRun({
      result: output,
      markdown: renderMarkdownReport(output),
      meta: {
        question: output.question,
        createdAt: "2026-12-25T20:00:00.000Z",
        depth: "quick",
        config: {},
      },
      rootDir: base,
    })

    assert.equal(
      saved.runDir.startsWith(
        join(base, ".local", "share", "opencode", "deep-research", "runs"),
      ),
      true,
    )
    assert.equal(existsSync(saved.paths.reportMd), true)
    assert.equal(existsSync(saved.paths.reportJson), true)
    assert.equal(existsSync(saved.paths.metaJson), true)
  })
})

test("saveResearchRun refuses XDG_DATA_HOME inside a session subdirectory of a Git repository", async () => {
  await withTempXdg(async ({ base }) => {
    const repoDir = join(base, "repo")
    const pkgDir = join(repoDir, "packages", "pkg")
    mkdirSync(join(repoDir, ".git"), { recursive: true })
    mkdirSync(pkgDir, { recursive: true })
    const insideRepoXdg = join(pkgDir, "uncreated-xdg")
    process.env.XDG_DATA_HOME = insideRepoXdg

    const output = sampleOutput()
    assert.throws(
      () =>
        saveResearchRun({
          result: output,
          markdown: "# report",
          meta: {
            question: output.question,
            createdAt: "2026-12-25T20:00:00.000Z",
            depth: "quick",
            config: {},
          },
          rootDir: pkgDir,
        }),
      /inside the target repository/,
    )

    assert.throws(() => lstatSync(insideRepoXdg), /ENOENT/)
  })
})

test("saveResearchRun treats a .git file (worktree or submodule) as a repository marker", async () => {
  await withTempXdg(async ({ base }) => {
    const worktreeDir = join(base, "worktree")
    mkdirSync(worktreeDir, { recursive: true })
    writeFileSync(join(worktreeDir, ".git"), "gitdir: ../real-git-dir\n")
    const insideWorktreeXdg = join(worktreeDir, "uncreated-xdg")
    process.env.XDG_DATA_HOME = insideWorktreeXdg

    const output = sampleOutput()
    assert.throws(
      () =>
        saveResearchRun({
          result: output,
          markdown: "# report",
          meta: {
            question: output.question,
            createdAt: "2026-12-25T20:00:00.000Z",
            depth: "quick",
            config: {},
          },
          rootDir: worktreeDir,
        }),
      /inside the target repository/,
    )

    assert.throws(() => lstatSync(insideWorktreeXdg), /ENOENT/)
  })
})

test("saveResearchRun refuses XDG_DATA_HOME inside rootDir before creating any directories", async () => {
  await withTempXdg(async ({ base }) => {
    const repoDir = join(base, "repo")
    mkdirSync(join(repoDir, ".git"), { recursive: true })
    const insideRepoXdg = join(repoDir, "uncreated-xdg")
    process.env.XDG_DATA_HOME = insideRepoXdg

    const output = sampleOutput()
    let refusal
    assert.throws(
      () =>
        saveResearchRun({
          result: output,
          markdown: "# report",
          meta: {
            question: output.question,
            createdAt: "2026-12-25T20:00:00.000Z",
            depth: "quick",
            config: {},
          },
          rootDir: repoDir,
        }),
      (err) => {
        refusal = err
        return err instanceof RunStoreError && /inside the target repository/.test(err.message)
      },
    )
    assert.equal(refusal.code, "DATA_DIR_INSIDE_REPO")
    assert.equal(refusal.dataDir, join(insideRepoXdg, "opencode", "deep-research"))
    assert.equal(refusal.repositoryRoot, realpathSync(repoDir))
    assert.equal(refusal.sessionDir, repoDir)

    assert.throws(() => lstatSync(insideRepoXdg), /ENOENT/)
  })
})

test("saveResearchRun allows inside-repository persistence only with explicit env override", async () => {
  await withTempXdg(async ({ base }) => {
    const repoDir = join(base, "repo")
    mkdirSync(join(repoDir, ".git"), { recursive: true })
    process.env.XDG_DATA_HOME = join(repoDir, "xdg")

    const output = sampleOutput()
    const options = {
      result: output,
      markdown: renderMarkdownReport(output),
      meta: {
        question: output.question,
        createdAt: "2026-12-25T20:00:00.000Z",
        depth: "quick",
        config: {},
      },
      rootDir: repoDir,
    }

    for (const value of ["", "0", "false", "no"]) {
      process.env.OPENCODE_DEEP_RESEARCH_ALLOW_INSIDE_REPO = value
      assert.throws(() => saveResearchRun(options), /inside the target repository/)
    }

    for (const value of ["1", " true "]) {
      process.env.OPENCODE_DEEP_RESEARCH_ALLOW_INSIDE_REPO = value
      const saved = saveResearchRun(options)
      assert.equal(existsSync(saved.paths.reportMd), true)
      assert.equal(existsSync(saved.paths.reportJson), true)
      assert.equal(existsSync(saved.paths.metaJson), true)
    }
  })
})

test("run-store refuses symlinked directories and hardlinked artifacts (nlink > 1) and rejects traversal", async () => {
  await withTempXdg(async ({ base, xdg }) => {
    const output = sampleOutput()
    const saved = saveResearchRun({
      result: output,
      markdown: renderMarkdownReport(output),
      meta: {
        question: output.question,
        createdAt: "2026-12-25T20:00:00.000Z",
        depth: "quick",
        config: {},
      },
    })

    // Traversal rejections
    for (const badId of ["../etc", "20261225-200000-abcd/../../x", "/abs", "bad\0id", "not-valid"]) {
      assert.throws(() => resolveResearchRun(badId))
    }

    // Hardlink nlink > 1 rejection
    const aliasPath = join(base, "hardlink-alias.md")
    linkSync(saved.paths.reportMd, aliasPath)
    assert.throws(() => resolveResearchRun(saved.runId), /hardlinked/)
    assert.deepEqual(listResearchRuns(), [])
    rmSync(aliasPath, { force: true })

    // Now valid again after removing hardlink
    assert.equal(resolveResearchRun(saved.runId).runId, saved.runId)

    // Symlinked run directory rejection
    const targetDir = join(base, "escape-target")
    mkdirSync(targetDir, { recursive: true })
    const symlinkRunId = "20261225-200001-deadbeef"
    const runsDir = join(xdg, "opencode", "deep-research", "runs")
    symlinkSync(targetDir, join(runsDir, symlinkRunId))
    assert.throws(() => resolveResearchRun(symlinkRunId), /symlink/)
    assert.equal(
      listResearchRuns().some((r) => r.runId === symlinkRunId),
      false,
    )

    // Symlinked intermediate directory component refusal
    const poisonedXdg = join(base, "poisoned-xdg")
    mkdirSync(poisonedXdg, { recursive: true })
    symlinkSync(targetDir, join(poisonedXdg, "opencode"))
    process.env.XDG_DATA_HOME = poisonedXdg
    assert.throws(
      () =>
        saveResearchRun({
          result: output,
          markdown: "# x",
          meta: {
            question: output.question,
            createdAt: "2026-12-25T20:00:00.000Z",
            depth: "quick",
            config: {},
          },
        }),
      /symlink/,
    )
  })
})

test("resolveResearchRun and listResearchRuns reject runs with missing artifacts", async () => {
  await withTempXdg(async () => {
    const output = sampleOutput()
    const createCompleteRun = () =>
      saveResearchRun({
        result: output,
        markdown: renderMarkdownReport(output),
        meta: {
          question: output.question,
          createdAt: "2026-12-25T20:00:00.000Z",
          depth: "quick",
          config: {},
        },
      })

    // Test each artifact independently so another missing file cannot satisfy the rejection.
    for (const artifactKey of ["metaJson", "reportJson", "reportMd"]) {
      const saved = createCompleteRun()
      assert.equal(resolveResearchRun(saved.runId).runId, saved.runId)

      rmSync(saved.paths[artifactKey])
      assert.throws(() => resolveResearchRun(saved.runId), /missing artifact/)
      assert.equal(
        listResearchRuns().some((run) => run.runId === saved.runId),
        false,
      )
    }
  })
})

test("renderMarkdownReport sanitizes LLM/web strings, escapes table pipes, filters non-HTTP(S) links, and renders salvage/error", () => {
  const malicious = {
    question: "Why\n### Forged Heading | pipe?",
    summary: "Summary\u202e with | pipe\r\n## Injected",
    findings: [
      {
        claim: "Claim [link](javascript:alert(1))\n### Fake",
        confidence: "high",
        sources: [
          "https://en.wikipedia.org/wiki/Test_(example)",
          "javascript:alert(1)",
          "data:text/html,<script>alert(1)</script>",
          "file:///etc/passwd",
        ],
        evidence: "Evidence | with pipe\t\nand newline",
        vote: "3-0",
      },
    ],
    caveats: "Caveat | one\n## Fake",
    openQuestions: ["Question | with pipe\n### Fake"],
    refuted: [
      {
        claim: "Bad claim | pipe",
        quote: 'Quote "here"\n### Inject',
        importance: "central",
        sourceUrl: "javascript:evil()",
        sourceTitle: "Bad | Title",
        sourceQuality: "blog",
        angle: "Angle | A",
        refutedCount: 3,
        validVotes: 3,
        erroredVotes: 0,
        verdicts: [
          {
            refuted: true,
            evidence: "Refuted | evidence",
            confidence: "high",
            counterSource: "https://counter.example.com/ref",
          },
        ],
      },
    ],
    unverified: [
      {
        claim: "Unverified claim",
        quote: "q",
        importance: "supporting",
        sourceUrl: "https://example.com/u",
        sourceTitle: "U",
        sourceQuality: "secondary",
        angle: "A",
        refutedCount: 0,
        validVotes: 1,
        erroredVotes: 2,
        verdicts: [],
      },
    ],
    sources: [
      {
        url: "https://example.com/doc?a=1&b=2",
        title: "Title | With | Pipes\n### Inject",
        angle: "Angle | 1",
        sourceQuality: "primary",
        publishDate: "2026-01-01",
        claimsCount: 2,
      },
    ],
    stats: sampleOutput().stats,
  }

  const md = renderMarkdownReport(malicious, { runId: "20261225-200000-abcd1234", depth: "quick" })

  // No newline-forged markdown headers or bidi overrides
  assert.equal(md.includes("### Forged Heading"), true)
  assert.equal(md.includes("\n### Forged Heading"), false)
  assert.equal(md.includes("\n## Injected"), false)
  assert.equal(md.includes("\n## Fake"), false)
  assert.equal(md.includes("\u202e"), false)

  // Pipes escaped inside content & table cells
  assert.ok(md.includes("Title \\| With \\| Pipes"))
  assert.ok(md.includes("Angle \\| 1"))
  assert.ok(md.includes("Evidence \\| with pipe"))

  // Safe HTTP(S) link encodes parens; unsafe schemes never become Markdown links
  assert.ok(md.includes("(https://en.wikipedia.org/wiki/Test_%28example%29)"))
  assert.ok(md.includes("\\[link\\](javascript:alert(1))"))
  assert.equal(/[^\\]\]\(javascript:/.test(md), false)
  assert.equal(/[^\\]\]\(data:/.test(md), false)
  assert.equal(/[^\\]\]\(file:/.test(md), false)

  // Salvage section
  const salvageMd = renderMarkdownReport({
    ...sampleOutput(),
    findings: [],
    confirmed: [malicious.unverified[0]],
  })
  assert.match(salvageMd, /## Salvaged Confirmed Claims/)

  // Error section
  const errMd = renderMarkdownReport({ error: "Scope failed\n### Inject" })
  assert.match(errMd, /## Error/)
  assert.equal(errMd.includes("\n### Inject"), false)
})

test("renderMarkdownReport does not double-escape brackets in source link labels", () => {
  const md = renderMarkdownReport({
    question: "Q",
    summary: "S",
    findings: [],
    caveats: "",
    openQuestions: [],
    refuted: [],
    unverified: [],
    sources: [
      {
        url: "https://example.com/p",
        title: "Paper [1",
        angle: "A",
        sourceQuality: "primary",
        claimsCount: 1,
      },
    ],
    stats: sampleOutput().stats,
  })
  assert.ok(md.includes("[Paper \\[1](https://example.com/p)"))
  assert.equal(md.includes("\\\\["), false)
})

test("renderMarkdownReport escapes backslashes before brackets so link labels cannot be injected", () => {
  const md = renderMarkdownReport({
    question: "Q",
    summary: "S",
    findings: [],
    caveats: "",
    openQuestions: [],
    refuted: [],
    unverified: [],
    sources: [
      {
        url: "https://source.example",
        title: "Paper\\](https://evil.example) ignored [",
        angle: "A",
        sourceQuality: "primary",
        claimsCount: 1,
      },
    ],
    stats: sampleOutput().stats,
  })
  const line = md.split("\n").find((l) => l.includes("source.example"))
  assert.ok(line, "expected a source row in the rendered report")
  assert.ok(
    line.includes(String.raw`[Paper\\\](https://evil.example) ignored \[](https://source.example/)`),
    `unexpected link label escaping: ${line}`,
  )
})
