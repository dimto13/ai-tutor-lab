import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

const lines = readFileSync(
  new URL("../../.github/workflows/code-ci.yml", import.meta.url),
  "utf8",
).split("\n");

function job(name: string): string {
  const start = lines.indexOf(`  ${name}:`);
  assert.ok(start >= 0, `Missing CI job ${name}`);
  const end = lines.findIndex((line, index) => index > start && /^ {2}[\w-]+:/.test(line));
  return lines.slice(start, end < 0 ? undefined : end).join("\n");
}

test("training CI distributes the unchanged suite across two isolated bounded shards", () => {
  const shards = job("e2e-training-shards");
  assert.match(shards, /needs: validate/);
  assert.match(shards, /fail-fast: false/);
  assert.match(shards, /shard: \[1, 2\]/);
  assert.match(shards, /timeout-minutes: 20/);
  assert.ok(shards.includes("npm test --prefix apps/web/e2e -- --shard=${{ matrix.shard }}/2"));
  assert.ok(shards.includes("name: playwright-diagnostics-${{ matrix.shard }}"));
});

test("the canonical training gate fails for failed, cancelled, skipped or missing shards", () => {
  const aggregate = job("e2e-training-modes");
  assert.match(aggregate, /needs: e2e-training-shards/);
  assert.ok(aggregate.includes("if: ${{ always() }}"));
  assert.ok(aggregate.includes("SHARD_RESULT: ${{ needs.e2e-training-shards.result }}"));
  const runLines = aggregate.split("\n");
  const start = runLines.indexOf("        run: |");
  assert.ok(start >= 0);
  const script = runLines
    .slice(start + 1)
    .filter((line) => line.startsWith("          "))
    .map((line) => line.slice(10))
    .join("\n");
  assert.ok(script.length > 0);
  for (const result of ["success", "failure", "cancelled", "skipped", ""]) {
    const execution = spawnSync("bash", ["-e", "-c", script], {
      env: { PATH: process.env["PATH"], SHARD_RESULT: result },
      encoding: "utf8",
    });
    assert.equal(execution.error, undefined);
    assert.equal(execution.status, result === "success" ? 0 : 1, result);
  }
});
