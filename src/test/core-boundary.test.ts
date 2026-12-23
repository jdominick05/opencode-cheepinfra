import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { runCli } from "../cli.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const srcCoreDir = path.join(repoRoot, "src", "core");

async function collectTsFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectTsFiles(full)));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      files.push(full);
    }
  }
  return files;
}

function hasUtf8Bom(buf: Buffer): boolean {
  return buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
}

describe("standalone core boundary & release hygiene", () => {
  it("src/core contains zero @opencode/ and zero effect imports", async () => {
    const files = await collectTsFiles(srcCoreDir);
    assert.ok(files.length >= 20, `Expected core source files under ${srcCoreDir}`);
    const names = new Set(files.map((f) => path.basename(f)));
    for (const required of [
      "auto-batch.ts",
      "cache-key.ts",
      "client.ts",
      "concurrency-budget.ts",
      "experiment.ts",
      "headless-runner.ts",
      "hierarchy.ts",
      "index.ts",
      "live-snapshot.ts",
      "protocol.ts",
      "prompts.ts",
      "research-telemetry.ts",
      "retry.ts",
      "scheduler.ts",
      "sse.ts",
      "stabilizer.ts",
      "telemetry.ts",
      "topology.ts",
      "types.ts",
      "workspace-isolation.ts",
    ]) {
      assert.ok(names.has(required), `Expected src/core/${required} to be scanned`);
    }

    const violations: string[] = [];
    const effectImportPatterns = [
      /from\s+["']effect(?:\/[^"']*)?["']/,
      /import\s+["']effect(?:\/[^"']*)?["']/,
      /import\s*\(\s*["']effect(?:\/[^"']*)?["']/,
      /require\s*\(\s*["']effect(?:\/[^"']*)?["']/,
    ];
    for (const file of files) {
      const content = await readFile(file, "utf8");
      if (content.includes("@opencode/")) {
        violations.push(`${path.relative(repoRoot, file)} (@opencode/)`);
      }
      if (effectImportPatterns.some((pattern) => pattern.test(content))) {
        violations.push(`${path.relative(repoRoot, file)} (effect)`);
      }
    }

    assert.deepEqual(
      violations,
      [],
      `src/core must stay harness-agnostic (found forbidden imports in: ${violations.join(", ")})`,
    );
  });

  it("package.json, package-lock.json, and gui/plugin.toml have no UTF-8 BOM and match cli --version (0.6.2)", async () => {
    const pkgPath = path.join(repoRoot, "package.json");
    const lockPath = path.join(repoRoot, "package-lock.json");
    const tomlPath = path.join(repoRoot, "gui", "plugin.toml");

    const pkgBuf = await readFile(pkgPath);
    const lockBuf = await readFile(lockPath);
    const tomlBuf = await readFile(tomlPath);

    assert.equal(hasUtf8Bom(pkgBuf), false, "package.json must not contain a UTF-8 BOM");
    assert.equal(hasUtf8Bom(lockBuf), false, "package-lock.json must not contain a UTF-8 BOM");
    assert.equal(hasUtf8Bom(tomlBuf), false, "gui/plugin.toml must not contain a UTF-8 BOM");

    const bomFiles = [
      path.join(repoRoot, "README.md"),
      path.join(repoRoot, "gui", "init.js"),
      path.join(repoRoot, "gui", "icons", "swarm.svg"),
      path.join(repoRoot, "src", "cli.ts"),
      path.join(repoRoot, "src", "plugin.ts"),
      ...(await collectTsFiles(srcCoreDir)),
    ];
    for (const file of bomFiles) {
      assert.equal(hasUtf8Bom(await readFile(file)), false, `${path.relative(repoRoot, file)} must not contain a UTF-8 BOM`);
    }

    const pkg = JSON.parse(pkgBuf.toString("utf8")) as { version: string };
    const lock = JSON.parse(lockBuf.toString("utf8")) as {
      version: string;
      packages?: Record<string, { version?: string }>;
    };
    const toml = tomlBuf.toString("utf8");
    const tomlVersionMatch = toml.match(/^version\s*=\s*"([^"]+)"/m);

    assert.equal(pkg.version, "0.6.2");
    assert.equal(lock.version, "0.6.2");
    assert.equal(lock.packages?.[""]?.version, "0.6.2");
    assert.equal(tomlVersionMatch?.[1], "0.6.2");

    let stdout = "";
    let stderr = "";
    const code = await runCli(["--version"], {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
      env: {},
    });
    assert.equal(code, 0);
    assert.equal(stderr, "");
    assert.equal(stdout, "0.6.2\n");
  });
});
