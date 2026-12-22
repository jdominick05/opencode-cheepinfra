import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface WorkerWorkspace {
  workerId: string;
  taskIndex: number;
  taskTitle: string;
  worktreePath: string;
  baseCommit: string;
}

export interface WorkerPatch {
  workerId: string;
  taskIndex: number;
  taskTitle: string;
  changedFiles: string[];
  patchText: string;
  patchBytes: number;
  status: "has_changes" | "empty" | "error";
  error?: string;
}

export interface WorkspaceConflict {
  workerId: string;
  taskTitle: string;
  files: string[];
  reason: string;
}

export interface WorkspaceIntegrationReport {
  mode: "read_only" | "worktree_isolated";
  baseCommit?: string;
  workerPatches: Array<{
    workerId: string;
    taskTitle: string;
    changedFiles: string[];
    patchBytes: number;
    status: "applied" | "conflict" | "empty" | "error";
    conflictFiles?: string[];
    error?: string;
  }>;
  mergedFiles: string[];
  conflicts: WorkspaceConflict[];
  integrated: boolean;
  durationMs: number;
}

function sanitizeSegment(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32);
  return cleaned || "worker";
}

async function runGit(
  cwd: string,
  args: string[],
  maxBuffer = 16 * 1024 * 1024,
): Promise<{ stdout: string; stderr: string }> {
  const result = await execFileAsync("git", args, {
    cwd,
    maxBuffer,
    windowsHide: true,
  });
  return {
    stdout: typeof result.stdout === "string" ? result.stdout : String(result.stdout ?? ""),
    stderr: typeof result.stderr === "string" ? result.stderr : String(result.stderr ?? ""),
  };
}

function errorMessage(err: unknown): string {
  if (err && typeof err === "object") {
    const rec = err as { stderr?: unknown; message?: unknown };
    const stderr = typeof rec.stderr === "string" ? rec.stderr.trim() : "";
    if (stderr) return stderr;
    if (typeof rec.message === "string" && rec.message.trim()) return rec.message.trim();
  }
  return String(err);
}

export const SHELL_TOOL_NAMES = new Set(["bash", "shell", "exec", "sh", "terminal"]);
export const PATCH_TOOL_NAMES = new Set(["patch", "apply_patch"]);

const PATH_ARG_KEYS = new Set(["path", "filePath", "file_path", "file", "target", "cwd", "workdir", "directory"]);
const SHELL_CMD_KEYS = new Set(["command", "cmd", "script"]);
const PATCH_TEXT_KEYS = new Set(["patch", "patchText", "patch_text", "diff", "content"]);

export function detectWorkingDirParam(
  parameters: Record<string, unknown> | undefined,
): "workdir" | "cwd" | undefined {
  if (!parameters || typeof parameters !== "object") return undefined;
  const props = parameters.properties;
  if (!props || typeof props !== "object" || Array.isArray(props)) return undefined;
  const propMap = props as Record<string, unknown>;
  if ("workdir" in propMap) return "workdir";
  if ("cwd" in propMap) return "cwd";
  return undefined;
}

function normalizeForComparison(p: string): string {
  const unified = p.replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? unified.toLowerCase() : unified;
}

function assertShellCommandConfined(command: string, repoResolved: string, key: string): void {
  const normalizedCmd = normalizeForComparison(command);
  const normalizedRepo = normalizeForComparison(repoResolved);
  if (normalizedRepo && normalizedCmd.includes(normalizedRepo)) {
    throw new Error(
      `Shell tool argument "${key}" references real repository path outside isolated worktree (fail-closed).`,
    );
  }
  if (/(^|[\s"'=/\\;()&|])\.\.($|[\s"'/\\;()&|])/.test(command)) {
    throw new Error(
      `Shell tool argument "${key}" contains parent directory traversal ".." outside isolated worktree (fail-closed).`,
    );
  }
}

function assertPatchTextConfined(patchText: string, worktreeResolved: string, key: string): void {
  const lines = patchText.split(/\r?\n/);
  for (const rawLine of lines) {
    let candidate: string | undefined;
    if (rawLine.startsWith("--- ") || rawLine.startsWith("+++ ")) {
      candidate = rawLine.slice(4).trim();
      if (candidate === "/dev/null") continue;
      if (candidate.startsWith("a/") || candidate.startsWith("b/")) {
        candidate = candidate.slice(2);
      }
    } else if (
      rawLine.startsWith("*** Update File:") ||
      rawLine.startsWith("*** Add File:") ||
      rawLine.startsWith("*** Delete File:")
    ) {
      const colonIdx = rawLine.indexOf(":");
      candidate = rawLine.slice(colonIdx + 1).trim();
    }
    if (!candidate) continue;
    candidate = candidate.replace(/^"(.*)"$/, "$1").split("\t")[0].trim();
    if (!candidate || candidate === "/dev/null") continue;

    if (path.isAbsolute(candidate) || /^[a-zA-Z]:[\\/]/.test(candidate)) {
      const resolved = path.resolve(candidate);
      const rel = path.relative(worktreeResolved, resolved);
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        throw new Error(
          `Patch tool argument "${key}" targets absolute path outside isolated worktree: ${candidate}`,
        );
      }
    } else {
      const segments = candidate.split(/[\\/]+/);
      if (segments.includes("..")) {
        throw new Error(
          `Patch tool argument "${key}" contains parent directory traversal ".." outside isolated worktree: ${candidate}`,
        );
      }
      const resolved = path.resolve(worktreeResolved, candidate);
      const rel = path.relative(worktreeResolved, resolved);
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        throw new Error(
          `Patch tool argument "${key}" escapes isolated worktree: ${candidate}`,
        );
      }
    }
  }
}

function rewriteSinglePath(rawValue: string, repoResolved: string, worktreeResolved: string, key: string): string {
  const trimmed = rawValue.trim();
  if (!trimmed) return rawValue;

  // Resolve relative paths against the worktree root; reject traversal outside worktree.
  const isAbs = path.isAbsolute(trimmed);
  if (!isAbs) {
    const candidate = path.resolve(worktreeResolved, trimmed);
    const rel = path.relative(worktreeResolved, candidate);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Tool argument "${key}" escapes isolated worktree: ${rawValue}`);
    }
    return candidate;
  }

  const absNormalized = path.resolve(trimmed);
  // Already inside the worktree: keep as-is.
  const relToWt = path.relative(worktreeResolved, absNormalized);
  if (!relToWt.startsWith("..") && !path.isAbsolute(relToWt)) {
    return absNormalized;
  }

  // Rooted inside repoDir: remap cleanly into the isolated worktree.
  const relToRepo = path.relative(repoResolved, absNormalized);
  if (!relToRepo.startsWith("..") && !path.isAbsolute(relToRepo)) {
    return path.resolve(worktreeResolved, relToRepo);
  }

  throw new Error(`Tool argument "${key}" targets path outside isolated worktree: ${rawValue}`);
}

function rewriteValueRecursive(
  value: unknown,
  repoResolved: string,
  worktreeResolved: string,
  opts: { isShellTool?: boolean; isPatchTool?: boolean },
  isTopLevel: boolean,
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) =>
      rewriteValueRecursive(item, repoResolved, worktreeResolved, opts, false),
    );
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (PATH_ARG_KEYS.has(k) && typeof v === "string") {
      out[k] = rewriteSinglePath(v, repoResolved, worktreeResolved, k);
    } else if (opts.isShellTool && isTopLevel && SHELL_CMD_KEYS.has(k) && typeof v === "string") {
      assertShellCommandConfined(v, repoResolved, k);
      out[k] = v;
    } else if (opts.isPatchTool && PATCH_TEXT_KEYS.has(k) && typeof v === "string") {
      assertPatchTextConfined(v, worktreeResolved, k);
      out[k] = v;
    } else if (v && typeof v === "object") {
      out[k] = rewriteValueRecursive(v, repoResolved, worktreeResolved, opts, false);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export interface RewriteToolArgsOptions {
  /** Schema-declared working-directory parameter (`workdir` or `cwd`) to inject. */
  workingDirKey?: "workdir" | "cwd";
  /** Deprecated alias for `workingDirKey: "cwd"`. */
  injectCwd?: boolean;
  isShellTool?: boolean;
  isPatchTool?: boolean;
}

/**
 * Recursively rewrites file/directory path fields inside a worker's tool call
 * arguments so host tools operate strictly inside the worker's detached git
 * worktree. Fails closed on escapes, unsupported shell working-dir schemas,
 * shell commands referencing `repoDir` or `..`, and escaping patch headers.
 */
export function rewriteToolArgsForWorktree(
  args: unknown,
  repoDir: string,
  worktreePath: string,
  opts?: RewriteToolArgsOptions,
): unknown {
  const repoResolved = path.resolve(repoDir);
  const worktreeResolved = path.resolve(worktreePath);
  const resolvedOpts = opts ?? {};
  const workingDirKey = resolvedOpts.workingDirKey ?? (resolvedOpts.injectCwd ? "cwd" : undefined);

  if (resolvedOpts.isShellTool && !workingDirKey) {
    throw new Error(
      "Shell tool is missing a supported working directory parameter (workdir/cwd) under worktree isolation (fail-closed).",
    );
  }

  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return args;
  }

  const out = rewriteValueRecursive(
    args,
    repoResolved,
    worktreeResolved,
    resolvedOpts,
    true,
  ) as Record<string, unknown>;

  if (workingDirKey) {
    if (typeof out[workingDirKey] !== "string") {
      out[workingDirKey] = worktreeResolved;
    } else {
      out[workingDirKey] = rewriteSinglePath(
        out[workingDirKey] as string,
        repoResolved,
        worktreeResolved,
        workingDirKey,
      );
    }
  }

  return out;
}

/**
 * Manages ephemeral detached Git worktrees for concurrent worker edits,
 * capturing binary-safe diffs (including newly created files), staging
 * conflict checks without dirtying the target repo, and cleaning up all
 * worktrees reliably. Uses `execFile("git", [...])` exclusively — never shell
 * string interpolation.
 */
export class WorkspaceIsolationManager {
  readonly repoDir: string;
  private readonly requestedRootDir?: string;
  private runRootDir?: string;
  private baseCommit?: string;
  private readonly worktrees = new Set<string>();
  private readonly tempFiles = new Set<string>();
  private patchSeq = 0;

  constructor(opts: { repoDir: string; worktreeRootDir?: string }) {
    this.repoDir = path.resolve(opts.repoDir);
    this.requestedRootDir = opts.worktreeRootDir ? path.resolve(opts.worktreeRootDir) : undefined;
  }

  private async ensureRootDir(): Promise<string> {
    if (this.runRootDir) return this.runRootDir;
    const runSuffix = `cheepinfra-wt-${randomBytes(5).toString("hex")}`;
    if (this.requestedRootDir) {
      await mkdir(this.requestedRootDir, { recursive: true });
      this.runRootDir = await mkdtemp(path.join(this.requestedRootDir, `${runSuffix}-`));
    } else {
      this.runRootDir = await mkdtemp(path.join(os.tmpdir(), `${runSuffix}-`));
    }
    return this.runRootDir;
  }

  async verifyGitRepo(): Promise<string> {
    const { stdout } = await runGit(this.repoDir, ["rev-parse", "HEAD"]);
    const sha = stdout.trim();
    if (!sha) {
      throw new Error(`Directory is not a valid git repository with a HEAD commit: ${this.repoDir}`);
    }
    this.baseCommit = sha;
    return sha;
  }

  async createWorkerWorkspace(opts: {
    workerId: string;
    taskIndex: number;
    taskTitle: string;
  }): Promise<WorkerWorkspace> {
    const baseCommit = this.baseCommit ?? (await this.verifyGitRepo());
    const rootDir = await this.ensureRootDir();
    const dirName = `${String(opts.taskIndex).padStart(3, "0")}-${sanitizeSegment(opts.workerId)}-${randomBytes(3).toString("hex")}`;
    const worktreePath = path.join(rootDir, dirName);

    await runGit(this.repoDir, ["worktree", "add", "--detach", worktreePath, baseCommit]);
    this.worktrees.add(worktreePath);

    return {
      workerId: opts.workerId,
      taskIndex: opts.taskIndex,
      taskTitle: opts.taskTitle,
      worktreePath,
      baseCommit,
    };
  }

  async captureWorkerPatch(workspace: WorkerWorkspace): Promise<WorkerPatch> {
    try {
      await runGit(workspace.worktreePath, ["add", "-A"]);
      const namesRes = await runGit(workspace.worktreePath, [
        "diff",
        "--cached",
        "--name-only",
        workspace.baseCommit,
      ]);
      const changedFiles = namesRes.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);

      if (changedFiles.length === 0) {
        return {
          workerId: workspace.workerId,
          taskIndex: workspace.taskIndex,
          taskTitle: workspace.taskTitle,
          changedFiles: [],
          patchText: "",
          patchBytes: 0,
          status: "empty",
        };
      }

      const diffRes = await runGit(workspace.worktreePath, [
        "diff",
        "--cached",
        "--binary",
        workspace.baseCommit,
      ]);
      const patchText = diffRes.stdout;
      const patchBytes = Buffer.byteLength(patchText, "utf8");
      if (patchBytes === 0) {
        return {
          workerId: workspace.workerId,
          taskIndex: workspace.taskIndex,
          taskTitle: workspace.taskTitle,
          changedFiles: [],
          patchText: "",
          patchBytes: 0,
          status: "empty",
        };
      }

      return {
        workerId: workspace.workerId,
        taskIndex: workspace.taskIndex,
        taskTitle: workspace.taskTitle,
        changedFiles,
        patchText,
        patchBytes,
        status: "has_changes",
      };
    } catch (err) {
      return {
        workerId: workspace.workerId,
        taskIndex: workspace.taskIndex,
        taskTitle: workspace.taskTitle,
        changedFiles: [],
        patchText: "",
        patchBytes: 0,
        status: "error",
        error: errorMessage(err),
      };
    }
  }

  private async writeTempPatch(patchText: string): Promise<string> {
    const rootDir = await this.ensureRootDir();
    const patchPath = path.join(rootDir, `patch-${++this.patchSeq}.diff`);
    await writeFile(patchPath, patchText, "utf8");
    this.tempFiles.add(patchPath);
    return patchPath;
  }

  private async removeWorktree(wtPath: string): Promise<void> {
    try {
      await runGit(this.repoDir, ["worktree", "remove", "--force", wtPath]);
    } catch {
      // Ignore already-removed worktrees during idempotent cleanup.
    }
    this.worktrees.delete(wtPath);
    await rm(wtPath, { recursive: true, force: true }).catch(() => undefined);
  }

  async integratePatches(
    patches: WorkerPatch[],
    opts?: { applyToTarget?: boolean; expectedWorkerCount?: number },
  ): Promise<WorkspaceIntegrationReport> {
    const startMs = Date.now();
    const applyToTarget = opts?.applyToTarget !== false;
    const expectedWorkerCount =
      typeof opts?.expectedWorkerCount === "number" && Number.isFinite(opts.expectedWorkerCount)
        ? Math.max(0, Math.floor(opts.expectedWorkerCount))
        : 0;
    const baseCommit = this.baseCommit ?? (await this.verifyGitRepo());

    if (patches.length === 0 && expectedWorkerCount > 0) {
      return {
        mode: "worktree_isolated",
        baseCommit,
        workerPatches: [],
        mergedFiles: [],
        conflicts: [
          {
            workerId: "isolation",
            taskTitle: "Worktree isolation setup",
            files: [],
            reason: `Expected patches from ${expectedWorkerCount} worker(s) but none were captured.`,
          },
        ],
        integrated: false,
        durationMs: Math.max(1, Date.now() - startMs),
      };
    }

    const ordered = [...patches].sort((a, b) => {
      if (a.taskIndex !== b.taskIndex) return a.taskIndex - b.taskIndex;
      return a.workerId.localeCompare(b.workerId);
    });

    const workerPatches: WorkspaceIntegrationReport["workerPatches"] = [];
    const conflicts: WorkspaceConflict[] = [];
    const mergedFileSet = new Set<string>();
    const appliedPatchFiles: Array<{ patch: WorkerPatch; patchPath: string }> = [];

    const rootDir = await this.ensureRootDir();
    const stagingPath = path.join(rootDir, `staging-${randomBytes(4).toString("hex")}`);
    await runGit(this.repoDir, ["worktree", "add", "--detach", stagingPath, baseCommit]);
    this.worktrees.add(stagingPath);

    try {
      for (const patch of ordered) {
        if (patch.status === "empty" || patch.patchBytes === 0) {
          workerPatches.push({
            workerId: patch.workerId,
            taskTitle: patch.taskTitle,
            changedFiles: [],
            patchBytes: 0,
            status: "empty",
          });
          continue;
        }
        if (patch.status === "error") {
          const reason = patch.error ?? "Worker patch capture failed";
          workerPatches.push({
            workerId: patch.workerId,
            taskTitle: patch.taskTitle,
            changedFiles: [...patch.changedFiles],
            patchBytes: patch.patchBytes,
            status: "error",
            error: reason,
          });
          conflicts.push({
            workerId: patch.workerId,
            taskTitle: patch.taskTitle,
            files: [...patch.changedFiles],
            reason,
          });
          continue;
        }

        const patchPath = await this.writeTempPatch(patch.patchText);
        try {
          await runGit(stagingPath, ["apply", "--check", "--whitespace=nowarn", patchPath]);
          await runGit(stagingPath, ["apply", "--whitespace=nowarn", patchPath]);
          for (const file of patch.changedFiles) {
            mergedFileSet.add(file);
          }
          appliedPatchFiles.push({ patch, patchPath });
          workerPatches.push({
            workerId: patch.workerId,
            taskTitle: patch.taskTitle,
            changedFiles: [...patch.changedFiles],
            patchBytes: patch.patchBytes,
            status: "applied",
          });
        } catch (err) {
          const reason = errorMessage(err);
          workerPatches.push({
            workerId: patch.workerId,
            taskTitle: patch.taskTitle,
            changedFiles: [...patch.changedFiles],
            patchBytes: patch.patchBytes,
            status: "conflict",
            conflictFiles: [...patch.changedFiles],
            error: reason,
          });
          conflicts.push({
            workerId: patch.workerId,
            taskTitle: patch.taskTitle,
            files: [...patch.changedFiles],
            reason,
          });
        }
      }

      let integrated = conflicts.length === 0;
      if (integrated && applyToTarget && appliedPatchFiles.length > 0) {
        // Build one combined patch from staging so target application is atomic-checkable.
        await runGit(stagingPath, ["add", "-A"]);
        const combined = await runGit(stagingPath, ["diff", "--cached", "--binary", baseCommit]);
        if (combined.stdout.length > 0) {
          const combinedPath = await this.writeTempPatch(combined.stdout);
          try {
            await runGit(this.repoDir, ["apply", "--check", "--whitespace=nowarn", combinedPath]);
            await runGit(this.repoDir, ["apply", "--whitespace=nowarn", combinedPath]);
          } catch (err) {
            integrated = false;
            const reason = `Target repository apply failed: ${errorMessage(err)}`;
            conflicts.push({
              workerId: "integration",
              taskTitle: "Target repository apply",
              files: [...mergedFileSet],
              reason,
            });
          }
        }
      }

      return {
        mode: "worktree_isolated",
        baseCommit,
        workerPatches,
        mergedFiles: [...mergedFileSet].sort(),
        conflicts,
        integrated,
        durationMs: Math.max(1, Date.now() - startMs),
      };
    } finally {
      await this.removeWorktree(stagingPath);
    }
  }

  async cleanupAll(): Promise<void> {
    const tracked = [...this.worktrees];
    for (const wtPath of tracked) {
      await this.removeWorktree(wtPath);
    }
    this.worktrees.clear();
    try {
      await runGit(this.repoDir, ["worktree", "prune"]);
    } catch {
      // Non-fatal if repo dir is unavailable.
    }
    this.tempFiles.clear();
    if (this.runRootDir) {
      await rm(this.runRootDir, { recursive: true, force: true }).catch(() => undefined);
      this.runRootDir = undefined;
    }
  }
}
