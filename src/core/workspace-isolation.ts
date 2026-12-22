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
    opts?: { applyToTarget?: boolean },
  ): Promise<WorkspaceIntegrationReport> {
    const startMs = Date.now();
    const applyToTarget = opts?.applyToTarget !== false;
    const baseCommit = this.baseCommit ?? (await this.verifyGitRepo());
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
