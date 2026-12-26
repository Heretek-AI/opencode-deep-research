import { randomBytes } from "node:crypto"
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import type { DeepResearchResult, ResearchStats } from "./schemas.ts"

export const RUN_ID = /^\d{8}-\d{6}-[a-z0-9-]{1,32}$/

export const RUN_FILES = Object.freeze({
  reportMd: "REPORT.md",
  reportJson: "report.json",
  metaJson: "meta.json",
})

export const ALLOW_INSIDE_REPO_ENV = "OPENCODE_DEEP_RESEARCH_ALLOW_INSIDE_REPO"

export type RunStoreErrorCode = "DATA_DIR_INSIDE_REPO"

export class RunStoreError extends Error {
  readonly code: RunStoreErrorCode
  readonly dataDir?: string
  readonly repositoryRoot?: string
  readonly sessionDir?: string

  constructor(
    message: string,
    details: {
      code: RunStoreErrorCode
      dataDir?: string
      repositoryRoot?: string
      sessionDir?: string
    },
  ) {
    super(message)
    this.name = "RunStoreError"
    this.code = details.code
    this.dataDir = details.dataDir
    this.repositoryRoot = details.repositoryRoot
    this.sessionDir = details.sessionDir
  }
}

export type RunMeta = {
  runId?: string
  question: string
  createdAt: string
  depth: string
  config: Record<string, unknown>
  stats?: ResearchStats
  durationMs?: number
  error?: string
}

export type SavedResearchRun = {
  runId: string
  runDir: string
  paths: {
    reportMd: string
    reportJson: string
    metaJson: string
  }
}

const realpathNativeSync: (p: string) => string =
  (realpathSync as unknown as { native: (p: string) => string }).native ?? realpathSync

function normSep(p: string): string {
  return sep === "\\" ? p.replaceAll("/", "\\") : p
}

function isContained(child: string, parent: string): boolean {
  const rel = relative(normSep(parent), normSep(child))
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function realpathAllowMissing(target: string): string {
  try {
    return realpathNativeSync(target)
  } catch {
    const parent = dirname(target)
    if (parent === target) return target
    return join(realpathAllowMissing(parent), basename(target))
  }
}

function samePath(a: string, b: string): boolean {
  const cx = realpathAllowMissing(normSep(a))
  const cy = realpathAllowMissing(normSep(b))
  if (process.platform === "win32") return cx.toLowerCase() === cy.toLowerCase()
  return cx === cy
}

function isWithin(child: string, parent: string): boolean {
  return samePath(child, parent) || isContained(child, parent)
}

function lstatOrNull(target: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(target)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return undefined
    throw err
  }
}

function allowInsideRepository(): boolean {
  const raw = String(process.env[ALLOW_INSIDE_REPO_ENV] ?? "")
    .trim()
    .toLowerCase()
  return raw === "1" || raw === "true"
}

function findRepositoryRoot(startDir: string): string | undefined {
  let current = realpathAllowMissing(resolve(startDir))
  for (;;) {
    if (lstatOrNull(join(current, ".git"))) {
      return current
    }
    const parent = dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

function insideRepoError(
  dataDir: string,
  repositoryRoot: string,
  sessionDir: string | undefined,
): RunStoreError {
  return new RunStoreError(
    `run-store: refused data directory "${dataDir}" located inside the target repository "${repositoryRoot}"`,
    {
      code: "DATA_DIR_INSIDE_REPO",
      dataDir,
      repositoryRoot,
      sessionDir,
    },
  )
}

function xdgDataBase(): string {
  const xdg = process.env.XDG_DATA_HOME
  if (typeof xdg === "string" && xdg.length > 0) {
    if (!isAbsolute(xdg)) {
      throw new Error("run-store: XDG_DATA_HOME must be an absolute path")
    }
    return xdg
  }
  return join(homedir(), ".local", "share")
}

export function deepResearchDataDir(): string {
  return join(xdgDataBase(), "opencode", "deep-research")
}

function buildRunPaths(runDir: string): SavedResearchRun["paths"] {
  return {
    reportMd: join(runDir, RUN_FILES.reportMd),
    reportJson: join(runDir, RUN_FILES.reportJson),
    metaJson: join(runDir, RUN_FILES.metaJson),
  }
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, "0")
}

function newRunId(): string {
  const now = new Date()
  const date = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}`
  const time = `${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`
  return `${date}-${time}-${randomBytes(4).toString("hex")}`
}

function assertExistingPrefixDirs(base: string, dataDir: string, runsDir: string): void {
  const prefixes = [
    resolve(base),
    resolve(base, "opencode"),
    resolve(dataDir),
    resolve(runsDir),
  ]
  for (const dir of prefixes) {
    const st = lstatOrNull(dir)
    if (!st) continue
    if (st.isSymbolicLink()) {
      throw new Error(`run-store: refused symlinked directory component: ${dir}`)
    }
    if (!st.isDirectory()) {
      throw new Error(`run-store: refused non-directory path component: ${dir}`)
    }
  }
}

function ensureSegmentBySegment(base: string, dataDir: string, runsDir: string): {
  realData: string
  realRuns: string
} {
  assertExistingPrefixDirs(base, dataDir, runsDir)

  const resolvedBase = resolve(base)
  const resolvedRuns = resolve(runsDir)
  const segments: string[] = []
  let cur = resolvedRuns
  while (lstatOrNull(cur) === undefined) {
    const parent = dirname(cur)
    if (parent === cur) break
    segments.unshift(basename(cur))
    cur = parent
  }

  const ancestorStat = lstatOrNull(cur)
  if (!ancestorStat) {
    throw new Error(`run-store: missing ancestor directory for ${runsDir}`)
  }
  if (cur === resolvedBase || isContained(cur, resolvedBase)) {
    if (ancestorStat.isSymbolicLink()) {
      throw new Error(`run-store: refused symlinked directory component: ${cur}`)
    }
    if (!ancestorStat.isDirectory()) {
      throw new Error(`run-store: refused non-directory path component: ${cur}`)
    }
  } else {
    const followed = statSync(cur)
    if (!followed.isDirectory()) {
      throw new Error(`run-store: ancestor is not a directory: ${cur}`)
    }
  }

  for (const seg of segments) {
    cur = join(cur, seg)
    mkdirSync(cur, { mode: 0o700 })
    chmodSync(cur, 0o700)
    const st = lstatSync(cur)
    if (st.isSymbolicLink()) {
      throw new Error(`run-store: refused symlinked directory component: ${cur}`)
    }
    if (!st.isDirectory()) {
      throw new Error(`run-store: refused non-directory path component: ${cur}`)
    }
  }

  const realData = realpathNativeSync(dataDir)
  const realRuns = realpathNativeSync(runsDir)
  if (!isContained(realRuns, realData)) {
    throw new Error("run-store: refused runs directory that escapes data directory")
  }
  return { realData, realRuns }
}

function atomicWrite(target: string, content: string, mode = 0o600): void {
  const existingTarget = lstatOrNull(target)
  if (existingTarget?.isSymbolicLink()) {
    throw new Error(`run-store: refused symlinked target file: ${target}`)
  }

  const tmp = join(
    dirname(target),
    `.${basename(target)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  )

  if (!fsConstants.O_NOFOLLOW) {
    const pre = lstatOrNull(tmp)
    if (pre) {
      throw new Error(`run-store: temp path already exists: ${tmp}`)
    }
  }

  const flags =
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    fsConstants.O_WRONLY |
    (fsConstants.O_NOFOLLOW ?? 0)

  let fd: number | undefined
  try {
    fd = openSync(tmp, flags, mode)
    const st = fstatSync(fd)
    if (!st.isFile()) {
      throw new Error(`run-store: temp artifact is not a regular file: ${tmp}`)
    }

    const buf = Buffer.from(content, "utf8")
    let offset = 0
    while (offset < buf.length) {
      const written = writeSync(fd, buf, offset, buf.length - offset)
      if (written <= 0) {
        throw new Error(`run-store: short write while writing ${target}`)
      }
      offset += written
    }

    try {
      fchmodSync(fd, mode)
    } catch {
      // Fallback handled after close
    }

    closeSync(fd)
    fd = undefined
    chmodSync(tmp, mode)
    renameSync(tmp, target)
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
    try {
      rmSync(tmp, { force: true })
    } catch {}
    throw err
  }
}

function assertArtifactSafe(filePath: string): void {
  const st = lstatOrNull(filePath)
  if (!st) {
    throw new Error(`run-store: missing artifact: ${filePath}`)
  }
  if (st.isSymbolicLink()) {
    throw new Error(`run-store: refused symlinked artifact: ${filePath}`)
  }
  if (!st.isFile()) {
    throw new Error(`run-store: refused non-regular artifact: ${filePath}`)
  }
  if (st.nlink > 1) {
    throw new Error(`run-store: refused hardlinked artifact (nlink=${st.nlink}): ${filePath}`)
  }

  let fd: number | undefined
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0))
    const fst = fstatSync(fd)
    if (!fst.isFile() || fst.nlink > 1) {
      throw new Error(`run-store: refused hardlinked or non-regular artifact: ${filePath}`)
    }
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

function validateRunArtifacts(paths: SavedResearchRun["paths"]): void {
  assertArtifactSafe(paths.reportMd)
  assertArtifactSafe(paths.reportJson)
  assertArtifactSafe(paths.metaJson)
}

export function saveResearchRun(options: {
  result: DeepResearchResult
  markdown: string
  meta: RunMeta
  rootDir?: string
}): SavedResearchRun {
  const base = xdgDataBase()
  const dataDir = join(base, "opencode", "deep-research")
  const runsDir = join(dataDir, "runs")

  const sessionDir =
    typeof options.rootDir === "string" && options.rootDir.length > 0
      ? resolve(options.rootDir)
      : undefined
  const repositoryRoot =
    sessionDir && !allowInsideRepository() ? findRepositoryRoot(sessionDir) : undefined

  if (repositoryRoot && isWithin(realpathAllowMissing(dataDir), repositoryRoot)) {
    throw insideRepoError(realpathAllowMissing(dataDir), repositoryRoot, sessionDir)
  }

  const { realData, realRuns } = ensureSegmentBySegment(base, dataDir, runsDir)

  if (repositoryRoot && (isWithin(realData, repositoryRoot) || isWithin(realRuns, repositoryRoot))) {
    throw insideRepoError(realData, repositoryRoot, sessionDir)
  }

  let runId = ""
  let runDir = ""
  let lastError: unknown
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const candidate = newRunId()
    const candidateDir = join(realRuns, candidate)
    try {
      mkdirSync(candidateDir, { mode: 0o700 })
      runId = candidate
      runDir = candidateDir
      break
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
        lastError = err
        continue
      }
      throw err
    }
  }

  if (!runDir) {
    throw new Error(
      `run-store: could not allocate a unique run id: ${lastError instanceof Error ? lastError.message : "unknown error"}`,
    )
  }

  chmodSync(runDir, 0o700)
  const dirStat = lstatSync(runDir)
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`run-store: refused non-directory or symlinked run dir: ${runDir}`)
  }

  const realRun = realpathNativeSync(runDir)
  if (!isContained(realRun, realRuns) || !isContained(realRun, realData)) {
    throw new Error("run-store: refused run directory that escapes data directory")
  }

  const paths = buildRunPaths(realRun)
  const metaPayload: RunMeta = {
    ...options.meta,
    runId,
  }

  atomicWrite(paths.reportMd, options.markdown, 0o600)
  atomicWrite(paths.reportJson, JSON.stringify(options.result, null, 2) + "\n", 0o600)
  atomicWrite(paths.metaJson, JSON.stringify(metaPayload, null, 2) + "\n", 0o600)

  return {
    runId,
    runDir: realRun,
    paths,
  }
}

export function resolveResearchRun(runId: string): SavedResearchRun {
  if (typeof runId !== "string" || !RUN_ID.test(runId)) {
    throw new Error("run-store: refused invalid run id")
  }
  if (
    isAbsolute(runId) ||
    runId.includes("..") ||
    runId.includes("/") ||
    runId.includes("\\") ||
    runId.includes("\0")
  ) {
    throw new Error("run-store: refused run id that escapes runs directory")
  }

  const base = xdgDataBase()
  const dataDir = join(base, "opencode", "deep-research")
  const runsDir = join(dataDir, "runs")

  assertExistingPrefixDirs(base, dataDir, runsDir)
  if (!lstatOrNull(runsDir)) {
    throw new Error(`run-store: run "${runId}" does not exist`)
  }

  const realData = realpathNativeSync(dataDir)
  const realRuns = realpathNativeSync(runsDir)
  if (!isContained(realRuns, realData)) {
    throw new Error("run-store: refused runs directory that escapes data directory")
  }

  const runDir = join(realRuns, runId)
  const stat = lstatOrNull(runDir)
  if (!stat) {
    throw new Error(`run-store: run "${runId}" does not exist`)
  }
  if (stat.isSymbolicLink()) {
    throw new Error("run-store: refused run dir that is a symlink")
  }
  if (!stat.isDirectory()) {
    throw new Error("run-store: refused run path that is not a directory")
  }

  const realRun = realpathNativeSync(runDir)
  if (!isContained(realRun, realRuns) || !isContained(realRun, realData)) {
    throw new Error("run-store: refused run dir that escapes the data directory")
  }

  const paths = buildRunPaths(realRun)
  validateRunArtifacts(paths)

  return {
    runId,
    runDir: realRun,
    paths,
  }
}

export function listResearchRuns(): SavedResearchRun[] {
  let base: string
  try {
    base = xdgDataBase()
  } catch {
    return []
  }
  const dataDir = join(base, "opencode", "deep-research")
  const runsDir = join(dataDir, "runs")

  try {
    assertExistingPrefixDirs(base, dataDir, runsDir)
  } catch {
    return []
  }

  if (!lstatOrNull(runsDir)) return []

  let realData: string
  let realRuns: string
  try {
    realData = realpathNativeSync(dataDir)
    realRuns = realpathNativeSync(runsDir)
  } catch {
    return []
  }

  if (!isContained(realRuns, realData)) return []

  const results: SavedResearchRun[] = []
  for (const name of readdirSync(realRuns)) {
    if (!RUN_ID.test(name)) continue
    const runDir = join(realRuns, name)
    let st
    try {
      st = lstatSync(runDir)
    } catch {
      continue
    }
    if (st.isSymbolicLink() || !st.isDirectory()) continue

    let realRun: string
    try {
      realRun = realpathNativeSync(runDir)
    } catch {
      continue
    }
    if (!isContained(realRun, realRuns) || !isContained(realRun, realData)) continue

    const paths = buildRunPaths(realRun)
    try {
      validateRunArtifacts(paths)
    } catch {
      continue
    }

    results.push({
      runId: name,
      runDir: realRun,
      paths,
    })
  }

  results.sort((a, b) => {
    if (a.runId < b.runId) return 1
    if (a.runId > b.runId) return -1
    return 0
  })

  return results
}
