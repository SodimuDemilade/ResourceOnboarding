// Usage (from server/):  npx tsx evals/run-evals.ts [--runs 5] [--scenario atlas-backend]
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runRoleAnalyst } from "../src/agents/roleAnalyst/agent.js";
import { runAccessTools } from "../src/agents/accessTools/agent.js";
import { runGuidance } from "../src/agents/guidance/agent.js";
import { SCENARIOS, TRACKED_PICKS, type Run, type Scenario } from "./cases.js";

const arg = (name: string) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const RUNS = Number(arg("runs") ?? 5);
const only = arg("scenario");
const CONCURRENCY = 2; // pipelines at a time, to stay well inside API rate limits

const scenarios = only ? SCENARIOS.filter((s) => s.name === only) : SCENARIOS;
if (scenarios.length === 0) { console.error(`Unknown scenario. Choose from: ${SCENARIOS.map((s) => s.name).join(", ")}`); process.exit(1); }

type Timed = { run: Run; ms: { role: number; access: number; guide: number; total: number } };

/** One production-like pipeline: role first, then access and guidance in parallel. */
async function pipeline(s: Scenario): Promise<Timed> {
  const { projectId, roleId, seniority, fullName } = s.intake;
  const t0 = Date.now();
  const role = await runRoleAnalyst({ projectId, roleId, seniority });
  const t1 = Date.now();
  if (!role.ok) return { run: { role, access: null, guide: null }, ms: { role: t1 - t0, access: 0, guide: 0, total: t1 - t0 } };
  let accessMs = 0, guideMs = 0;
  const [access, guide] = await Promise.all([
    runAccessTools({ projectId, roleId, roleProfile: role.data }).then((r) => { accessMs = Date.now() - t1; return r; }),
    runGuidance({ projectId, roleId, seniority, fullName, roleProfile: role.data }).then((r) => { guideMs = Date.now() - t1; return r; }),
  ]);
  return { run: { role, access, guide }, ms: { role: t1 - t0, access: accessMs, guide: guideMs, total: Date.now() - t0 } };
}

/** Runs tasks with at most `limit` in flight at once. */
async function pool<T>(tasks: (() => Promise<T>)[], limit: number): Promise<T[]> {
  const results: T[] = new Array(tasks.length);
  let next = 0;
  async function worker() {
    while (next < tasks.length) {
      const i = next++;
      results[i] = await tasks[i]!();
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return results;
}

const percentile = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? 0; };
const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

const started = Date.now();
const jobs = scenarios.flatMap((s) => Array.from({ length: RUNS }, (_, i) => async () => {
  const result = await pipeline(s);
  process.stdout.write(`  ${s.name} run ${i + 1}/${RUNS} done (${secs(result.ms.total)})\n`);
  return { scenario: s, ...result };
}));
console.log(`Running ${scenarios.length} scenario(s) × ${RUNS} runs = ${jobs.length} pipelines…\n`);
const results = await pool(jobs, CONCURRENCY);

// ---------- score ----------

type Row = { scenario: string; id: string; rule: string; passed: number; total: number; failures: string[] };
const rows: Row[] = [];
for (const s of scenarios) {
  const runs = results.filter((r) => r.scenario === s);
  for (const c of s.checks) {
    const failures = runs.map((r) => c.check(r.run)).filter((f): f is string => f !== null);
    rows.push({ scenario: s.name, id: c.id, rule: c.rule, passed: runs.length - failures.length, total: runs.length, failures });
  }
}

const allAgentResults = results.flatMap((r) => [r.run.role, r.run.access, r.run.guide]).filter((x) => x !== null);
const tokens = allAgentResults.reduce((sum, r) => sum + r.usage.inputTokens + r.usage.outputTokens, 0);
const retried = allAgentResults.filter((r) => r.attempts > 1).length;
const failedCalls = allAgentResults.filter((r) => !r.ok).length;
const totals = results.map((r) => r.ms.total);

// ---------- report ----------

const pct = (r: Row) => Math.round((r.passed / r.total) * 100);
const lines: string[] = [];
lines.push(`# Evaluation results`, ``, `${new Date().toISOString()} · ${RUNS} runs per scenario · ${results.length} pipelines`, ``);
lines.push(`| Scenario | Case | Rule | Passed | Rate |`, `| --- | --- | --- | --- | --- |`);
for (const r of rows) lines.push(`| ${r.scenario} | ${r.id} | ${r.rule} | ${r.passed}/${r.total} | ${pct(r)}% |`);

lines.push(``, `## Failures`, ``);
const failing = rows.filter((r) => r.failures.length);
if (failing.length === 0) lines.push(`None.`);
for (const r of failing) lines.push(`- **${r.scenario} ${r.id}**: ${[...new Set(r.failures)].join("; ")}`);

lines.push(``, `## Judgement calls (AT-7): how often each was recommended`, ``);
for (const [name, ids] of Object.entries(TRACKED_PICKS)) {
  const runs = results.filter((r) => r.scenario.name === name);
  if (!runs.length) continue;
  const counts = ids.map((id) => `${id} ${runs.filter((r) => r.run.access?.ok && r.run.access.data.items.some((i) => i.catalogueId === id)).length}/${runs.length}`);
  lines.push(`- ${name}: ${counts.join(" · ")}`);
}

lines.push(``, `## Cost and latency`, ``);
lines.push(`- Pipeline time: median ${secs(percentile(totals, 50))}, slowest ${secs(Math.max(...totals))}`);
lines.push(`- Guidance time: median ${secs(percentile(results.map((r) => r.ms.guide), 50))} · Role: median ${secs(percentile(results.map((r) => r.ms.role), 50))}`);
lines.push(`- Tokens: ${tokens.toLocaleString()} total, ${Math.round(tokens / results.length).toLocaleString()} per pipeline`);
lines.push(`- Agent calls retried: ${retried} of ${allAgentResults.length} · failed: ${failedCalls}`);
lines.push(`- Wall-clock time: ${secs(Date.now() - started)}`);

const report = lines.join("\n");
console.log("\n" + report);

const dir = join(import.meta.dirname, "results");
mkdirSync(dir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
writeFileSync(join(dir, `${stamp}.md`), report);
writeFileSync(join(dir, `${stamp}.json`), JSON.stringify({ runs: RUNS, rows, outputs: results.map((r) => ({ scenario: r.scenario.name, ms: r.ms, run: r.run })) }, null, 2));
console.log(`\nSaved evals/results/${stamp}.md and .json`);
