import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// #633: listMySkillProfiles failed in the cloud with AppSync errorType "Code" ("Runtime Error"),
// on the dashboard, in the completion and on retry, while listMyScenarioRuns and listMyScoreEvents
// read the same tables with the same constructs successfully. The only construct of the skill
// profile pipeline that is neither documented for APPSYNC_JS nor used by a working resolver was
// array destructuring in a for-of head. The gate rejects array destructuring like the other
// undocumented constructs, because Node and the AppSync ESLint rules both accept it and only the
// deployed runtime fails.

const validator = fileURLToPath(
  new URL("../../scripts/validate-attestation-appsync-runtime.mjs", import.meta.url),
);

function runValidator(files: readonly string[] = []) {
  return spawnSync(process.execPath, [validator, ...files], { encoding: "utf8" });
}

test("the APPSYNC_JS gate rejects array destructuring in resolvers", async () => {
  const directory = await mkdtemp(join(tmpdir(), "appsync-runtime-"));
  const resolver = join(directory, "destructuring-resolver.js");
  try {
    await writeFile(
      resolver,
      [
        "const TABLE = { a: ['x'] };",
        "export function request() {",
        "  const result = {};",
        "  for (const [key, values] of Object.entries(TABLE)) result[key] = values;",
        "  const [first] = TABLE.a;",
        "  let assigned = '';",
        "  [assigned] = TABLE.a;",
        "  for ([assigned] of Object.values(TABLE)) result[assigned] = first;",
        "  ({ a: [assigned] } = TABLE);",
        "  const literal = [assigned];",
        "  return { payload: { result, first, literal } };",
        "}",
        "export function response(ctx) {",
        "  return ctx.result;",
        "}",
        "",
      ].join("\n"),
    );
    const run = runValidator([resolver]);
    assert.equal(run.status, 1, run.stdout + run.stderr);
    const findings = run.stderr
      .split("\n")
      .filter((line) => line.includes("appsync/no-array-destructuring"));
    assert.deepEqual(
      findings.map((line) => line.match(/:(\d+):\d+ /)?.[1]),
      ["4", "5", "7", "8", "9"],
      run.stderr,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("every resolver in amplify/data passes the APPSYNC_JS gate", () => {
  const run = runValidator();
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /APPSYNC_JS validation passed for \d+ resolver\(s\)\./);
});

test("the APPSYNC_JS gate reports invalid CLI file arguments", async () => {
  const directory = await mkdtemp(join(tmpdir(), "appsync-runtime-"));
  try {
    for (const invalid of [directory, join(directory, "missing.js")]) {
      const run = runValidator([invalid]);
      assert.equal(run.status, 1, run.stdout + run.stderr);
      assert.equal(run.stderr.trim(), "Cannot read resolver file: " + invalid);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
