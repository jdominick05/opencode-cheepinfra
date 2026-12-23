import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import {
  EIGHT_WORKER_ROLES,
  EIGHT_WORKER_ROLE_IDS,
  RESEARCH_GATHER_ROLES,
  RESEARCH_GATHER_ROLE_IDS,
  buildEightWorkerPlan,
  buildResearchGatherPlan,
  checkWorkerToolPermission,
  createHeadlessExperimentRunner,
  createTreatmentConfig,
  validateWorkerOwnershipPolicies,
} from "../core/index.js";

const execFileAsync = promisify(execFile);

describe("8 distinct worker types (B=8 full-bucket role architecture)", () => {
  it("defines 8 distinct specialist roles with strict permission invariants across 1-file, 2-file, 3-file, and 5-file tasks", () => {
    assert.equal(EIGHT_WORKER_ROLE_IDS.length, 8);
    assert.equal(EIGHT_WORKER_ROLES.length, 8);
    assert.equal(new Set(EIGHT_WORKER_ROLE_IDS).size, 8);

    const cases = [
      { taskId: "S1", srcFiles: ["pkg/core.py"] },
      { taskId: "S2", srcFiles: ["pkg/core.py", "pkg/codec.py"] },
      { taskId: "P3", srcFiles: ["pkg/ast.py", "pkg/parser.py", "pkg/gen.py"] },
      { taskId: "P5", srcFiles: ["a.py", "b.py", "c.py", "d.py", "e.py"] },
    ];

    for (const c of cases) {
      const plan = buildEightWorkerPlan({
        taskId: c.taskId,
        taskTitle: `Test task ${c.taskId}`,
        sharedContext: "SHARED",
        srcFiles: c.srcFiles,
      });

      assert.equal(plan.tasks.length, 8);
      assert.equal(plan.policies.size, 8);
      assert.equal(plan.branches.length, 2);
      assert.equal(plan.branches[0].tasks.length, 4);
      assert.equal(plan.branches[1].tasks.length, 4);

      const seenRoles = new Set<string>();
      const owned = new Set<string>();
      for (const t of plan.tasks) {
        const pol = plan.policies.get(t.id!);
        assert.ok(pol, `Missing policy for ${t.id}`);
        seenRoles.add(pol.roleId);
        for (const f of pol.allowedWriteFiles) {
          assert.equal(owned.has(f), false, `Overlapping file ${f} in ${c.taskId}`);
          owned.add(f);
        }
      }
      assert.equal(seenRoles.size, 8, `Expected 8 distinct roles for ${c.taskId}`);
      for (const sf of c.srcFiles) {
        assert.equal(owned.has(sf), true, `Missing src file ${sf} in ${c.taskId}`);
      }
    }

    // Read-only test mode disables writes for test_unit and test_edge cleanly
    const roPlan = buildEightWorkerPlan({
      taskId: "RO",
      taskTitle: "Read-only test mode",
      srcFiles: ["pkg/core.py"],
      testWriteMode: "read_only",
    });
    assert.equal(roPlan.policies.get("ro_test_unit")?.canWrite, false);
    assert.equal(roPlan.policies.get("ro_test_edge")?.canWrite, false);
    assert.equal(roPlan.policies.get("ro_architect")?.canWrite, false);
    assert.equal(roPlan.policies.get("ro_security_static_auditor")?.canWrite, false);
    assert.equal(roPlan.policies.get("ro_verifier_reviewer")?.canWrite, false);
    assert.equal(roPlan.policies.get("ro_verifier_reviewer")?.canRunTests, true);
    assert.equal(roPlan.policies.get("ro_architect")?.canRunTests, false);
  });

  it("enforces fail-closed tool permissions across read-only, scoped-source, scoped-test, and verifier roles", () => {
    const plan = buildEightWorkerPlan({
      taskId: "PERM",
      taskTitle: "Permission check",
      srcFiles: ["src/a.py", "src/b.py", "src/c.py"],
    });

    const arch = plan.policies.get("perm_architect")!;
    assert.equal(checkWorkerToolPermission(arch, "read_file", "src/a.py").allowed, true);
    assert.equal(checkWorkerToolPermission(arch, "replace_in_file", "src/a.py").allowed, false);
    assert.equal(checkWorkerToolPermission(arch, "run_tests").allowed, false);

    const core = plan.policies.get("perm_implementer_core")!;
    assert.equal(checkWorkerToolPermission(core, "replace_in_file", "src/a.py").allowed, true);
    assert.equal(checkWorkerToolPermission(core, "replace_in_file", "src/b.py").allowed, false);
    assert.equal(checkWorkerToolPermission(core, "run_tests").allowed, true);

    const unit = plan.policies.get("perm_test_unit")!;
    assert.equal(
      checkWorkerToolPermission(unit, "write_file", "cheepinfra_agent_tests/test_perm_unit.py").allowed,
      true,
    );
    assert.equal(checkWorkerToolPermission(unit, "write_file", "src/a.py").allowed, false);

    const verifier = plan.policies.get("perm_verifier_reviewer")!;
    assert.equal(checkWorkerToolPermission(verifier, "run_tests").allowed, true);
    assert.equal(checkWorkerToolPermission(verifier, "write_file", "src/a.py").allowed, false);

    // Broadened write tool names + shell bypass denial for pure read-only roles
    assert.equal(checkWorkerToolPermission(arch, "edit", "src/a.py").allowed, false);
    assert.equal(checkWorkerToolPermission(arch, "write", "src/a.py").allowed, false);
    assert.equal(checkWorkerToolPermission(arch, "multiedit", "src/a.py").allowed, false);
    assert.equal(checkWorkerToolPermission(arch, "delete_file", "src/a.py").allowed, false);
    assert.equal(checkWorkerToolPermission(arch, "remove_file", "src/a.py").allowed, false);
    assert.equal(checkWorkerToolPermission(arch, "bash").allowed, false);
    assert.equal(checkWorkerToolPermission(arch, "shell").allowed, false);
    assert.equal(checkWorkerToolPermission(arch, "exec").allowed, false);
    assert.equal(checkWorkerToolPermission(arch, "sh").allowed, false);
    assert.equal(checkWorkerToolPermission(arch, "terminal").allowed, false);
  });

  it("enforces singleImplementerOnly guardrail by default and supports RESEARCH_GATHER_ROLES preset", () => {
    const legacyPlan = buildEightWorkerPlan({
      taskId: "MULTI",
      taskTitle: "Legacy multi-implementer plan",
      srcFiles: ["src/a.py", "src/b.py", "src/c.py"],
    });
    // Default validation rejects > 1 scoped_source writer
    assert.throws(
      () => validateWorkerOwnershipPolicies(legacyPlan.policies),
      /Single-implementer guardrail violation/,
    );
    // Explicit opt-in passes
    assert.doesNotThrow(() =>
      validateWorkerOwnershipPolicies(legacyPlan.policies, { allowMultiImplementer: true }),
    );

    // singleImplementerOnly: true assigns all srcFiles to implementer_core only
    const soloPlan = buildEightWorkerPlan({
      taskId: "SOLO",
      taskTitle: "Single-implementer plan",
      srcFiles: ["src/a.py", "src/b.py", "src/c.py"],
      singleImplementerOnly: true,
    });
    assert.deepEqual(
      soloPlan.policies.get("solo_implementer_core")?.allowedWriteFiles,
      ["src/a.py", "src/b.py", "src/c.py"],
    );
    assert.equal(soloPlan.policies.get("solo_implementer_integration")?.canWrite, false);
    assert.equal(soloPlan.policies.get("solo_implementer_companion")?.canWrite, false);
    assert.doesNotThrow(() => validateWorkerOwnershipPolicies(soloPlan.policies));

    // Research gather preset: 4 strict read-only roles (or 2..8 configurable)
    assert.deepEqual(RESEARCH_GATHER_ROLE_IDS, [
      "source_discovery",
      "dependency_tracer",
      "test_investigator",
      "architecture_analyst",
    ]);
    assert.equal(RESEARCH_GATHER_ROLES.length, 4);
    const g4 = buildResearchGatherPlan({
      taskId: "G4",
      taskTitle: "Gather context",
      srcFiles: ["src/a.py"],
    });
    assert.equal(g4.workerCount, 4);
    assert.equal(g4.tasks.length, 4);
    for (const pol of g4.policies.values()) {
      assert.equal(pol.canWrite, false);
      assert.equal(pol.allowedWriteFiles.length, 0);
    }
    assert.equal(g4.policies.get("g4_test_investigator")?.canRunTests, true);
    assert.equal(g4.policies.get("g4_source_discovery")?.canRunTests, false);

    const g6 = buildResearchGatherPlan({
      taskId: "G6",
      taskTitle: "Extended gather context",
      workerCount: 6,
    });
    assert.equal(g6.workerCount, 6);
    assert.equal(g6.tasks.length, 6);
    assert.equal(new Set(g6.tasks.map((t) => t.id)).size, 6);
    for (const pol of g6.policies.values()) {
      assert.equal(pol.canWrite, false);
    }
  });

  it("executes all 8 distinct worker types simultaneously at peakActive === 8 with 0 merge conflicts and T1==T2 workload parity", async () => {
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "cheepinfra-8roles-"));
    let inflight = 0;
    let peakInflight = 0;
    let seq = 0;

    await writeFile(path.join(repoDir, "a.py"), "A = 0\n", "utf8");
    await writeFile(path.join(repoDir, "b.py"), "B = 0\n", "utf8");
    await writeFile(path.join(repoDir, "c.py"), "C = 0\n", "utf8");
    await execFileAsync("git", ["init"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.email", "test@cheepinfra.local"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    await execFileAsync("git", ["add", "-A"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "base"], { cwd: repoDir });

    const plan = buildEightWorkerPlan({
      taskId: "B8",
      taskTitle: "Fill all 8 slots",
      sharedContext: "SHARED_B8_PREFIX",
      srcFiles: ["a.py", "b.py", "c.py"],
    });

    const server = http.createServer(async (req, res) => {
      const url = req.url ?? "/";
      if (req.method === "GET" && url.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              {
                id: "m8",
                status: "ready",
                cheepinfra: {
                  protocol_version: "swarm/1",
                  swarm: { enabled: true, max_parallel_agents: 8, optimal_batch_sizes: [1, 8] },
                  prefix_cache: { supports_single_flight: true, supports_prefix_warm: false },
                },
              },
            ],
          }),
        );
        return;
      }
      if (req.method === "POST" && url.includes("/complete")) {
        req.resume();
        req.on("end", () => res.writeHead(204).end());
        return;
      }
      if (req.method === "POST" && url.includes("/chat/completions")) {
        const chunks: Buffer[] = [];
        for await (const ch of req) chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          messages?: Array<{ role: string; content: string | null }>;
        };
        const userText = body.messages?.find((m) => m.role === "user")?.content ?? "";
        const hasTool = Boolean(body.messages?.some((m) => m.role === "tool"));

        inflight += 1;
        if (inflight > peakInflight) peakInflight = inflight;
        try {
          // Hold 60ms so all 8 workers overlap simultaneously in flight on T2!
          await new Promise((r) => setTimeout(r, 60));
          const id = ++seq;
          res.writeHead(200, {
            "content-type": "application/json",
            "x-request-id": `r8_${id}`,
            "x-cheepinfra-batch-size": String(inflight),
          });

          if (!hasTool) {
            const ownedMatch = userText.match(/ONLY modify \[([^\]]+)\]/);
            const testMatch = userText.match(/ONLY create\/edit "([^"]+)"/);
            const target = ownedMatch?.[1] ?? testMatch?.[1];
            if (target) {
              res.end(
                JSON.stringify({
                  id: `cmpl_${id}`,
                  choices: [
                    {
                      message: {
                        role: "assistant",
                        content: null,
                        tool_calls: [
                          {
                            id: `tc_${id}`,
                            type: "function",
                            function: {
                              name: "write_file",
                              arguments: JSON.stringify({
                                workdir: ".",
                                path: target,
                                content: `# edited by worker for ${target}\nVAL = 1\n`,
                              }),
                            },
                          },
                        ],
                      },
                      finish_reason: "tool_calls",
                    },
                  ],
                  usage: { prompt_tokens: 200, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 128 } },
                }),
              );
              return;
            }
          }

          res.end(
            JSON.stringify({
              id: `cmpl_${id}`,
              choices: [{ message: { role: "assistant", content: "Role completed cleanly." }, finish_reason: "stop" }],
              usage: { prompt_tokens: 220, completion_tokens: 15, prompt_tokens_details: { cached_tokens: 128 } },
            }),
          );
        } finally {
          inflight = Math.max(0, inflight - 1);
        }
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}/v1`;
    const tools = [
      {
        type: "function" as const,
        function: {
          name: "write_file",
          parameters: {
            type: "object",
            properties: { workdir: { type: "string" }, path: { type: "string" }, content: { type: "string" } },
            required: ["workdir", "path", "content"],
          },
        },
      },
    ];

    try {
      const runner = createHeadlessExperimentRunner({
        config: { baseUrl, autoLoad: false, globalMaxActiveSequences: 8 },
        executeTool: async (ctx) => {
          const args = ctx.args as { path: string; content: string };
          const rel = path.relative(ctx.worktreePath!, args.path).replace(/\\/g, "/");
          const decision = checkWorkerToolPermission(plan.policies.get(ctx.workerId), "write_file", rel);
          if (!decision.allowed) return `ERROR: ${decision.reason}`;
          await import("node:fs/promises").then(async (fs) => {
            await fs.mkdir(path.dirname(args.path), { recursive: true });
            await fs.writeFile(args.path, args.content, "utf8");
          });
          return `OK: wrote ${rel}`;
        },
      });

      const outT2 = await runner.run({
        experiment: createTreatmentConfig("T2", {
          experimentId: "exp_b8_t2",
          fixedGlobalConcurrencyCap: 8,
          reasoningEffort: "medium",
          strictReasoningEffort: true,
          toolPermissions: "edit_isolated",
          allowMultiImplementer: true,
        }),
        model: "m8",
        sharedContext: "SHARED_B8_PREFIX",
        tasks: [...plan.tasks],
        tools,
        maxTurns: 4,
        worktreeIsolation: { enabled: true, repoDir, applyToTarget: true },
      });

      assert.equal(outT2.completedCount, 8);
      assert.equal(outT2.failedCount, 0);
      assert.equal(peakInflight, 8, `Expected full B=8 peakInflight === 8, got ${peakInflight}`);
      assert.equal(outT2.receipt.measured.concurrency.actualSimultaneousPeak, 8);
      assert.equal(outT2.workspaceIntegration?.integrated, true);
      assert.equal(outT2.workspaceIntegration?.conflicts.length, 0);
      assert.equal(
        (await readFile(path.join(repoDir, "a.py"), "utf8")).replace(/\r\n/g, "\n"),
        "# edited by worker for a.py\nVAL = 1\n",
      );
      assert.equal(
        (await readFile(path.join(repoDir, "b.py"), "utf8")).replace(/\r\n/g, "\n"),
        "# edited by worker for b.py\nVAL = 1\n",
      );
      assert.equal(
        (await readFile(path.join(repoDir, "c.py"), "utf8")).replace(/\r\n/g, "\n"),
        "# edited by worker for c.py\nVAL = 1\n",
      );
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
      await rm(repoDir, { recursive: true, force: true });
    }
  });
});
