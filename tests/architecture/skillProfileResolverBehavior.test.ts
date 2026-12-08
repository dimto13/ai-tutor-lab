import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

// #633 changes how skill-profile-calculate.js walks its technology table. This runs the whole
// listMySkillProfiles pipeline (score loader, run loader, projection) to keep its contract intact:
// the owner comes from the token only, evidence outside that owner or beyond the window fails, and
// points count only for eligible scenario versions.

type Resolver = {
  request: (ctx: Record<string, unknown>) => Record<string, unknown>;
  response: (ctx: Record<string, unknown>) => unknown;
};

const NOW = 1_796_700_000_000;

const util = {
  unauthorized(): never {
    throw new Error("Unauthorized");
  },
  error(message: string, type?: string): never {
    throw new Error(`${type ?? "ResolverError"}: ${message}`);
  },
  base64Encode(value: string): string {
    return Buffer.from(value, "utf8").toString("base64");
  },
  dynamodb: {
    toMapValues(value: Record<string, unknown>): Record<string, unknown> {
      return value;
    },
  },
  time: {
    nowEpochMilliSeconds(): number {
      return NOW;
    },
  },
};

async function compileResolver(name: string): Promise<Resolver> {
  const source = await readFile(new URL(`../../amplify/data/${name}`, import.meta.url), "utf8");
  const executable =
    source.replace(/^import[^\n]*\n/gm, "").replace(/export function /g, "function ") +
    "\nglobalThis.__resolver = { request, response };";
  const sandbox: Record<string, unknown> = { util };
  runInNewContext(executable, sandbox, { filename: name });
  return sandbox["__resolver"] as Resolver;
}

const [loadScores, loadRuns, calculate] = await Promise.all([
  compileResolver("skill-profile-load-score-events.js"),
  compileResolver("skill-profile-load-runs.js"),
  compileResolver("skill-profile-calculate.js"),
]);

interface Evidence {
  items: Record<string, unknown>[];
  nextToken?: string | null;
}

function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function runPipeline(identity: Record<string, unknown>, scores: Evidence, runs: Evidence) {
  const ctx: Record<string, unknown> = { identity, args: {}, stash: {}, error: null };
  const scoreRequest = loadScores.request(ctx);
  ctx["result"] = { nextToken: null, ...scores };
  loadScores.response(ctx);
  const runRequest = loadRuns.request(ctx);
  ctx["result"] = { nextToken: null, ...runs };
  loadRuns.response(ctx);
  calculate.request(ctx);
  ctx["result"] = {};
  return plain({ scoreRequest, runRequest, profiles: calculate.response(ctx) });
}

const tenantIdentity = { sub: "user-1", groups: ["tenant:acme"] };
const owner = { tenantId: "acme", userId: "user-1" };

function ownerKey(prefix: string, tenantId: string, userId: string): string {
  return [prefix, util.base64Encode(tenantId), util.base64Encode(userId)].join(".");
}

function run(scenarioId: string, mode: string, evidenceEligible: boolean, sourceRevision: number) {
  return { ...owner, scenarioId, scenarioVersion: "3", mode, evidenceEligible, sourceRevision };
}

function score(scenarioId: string, pointsDelta: number, sourceRevision: number) {
  return { ...owner, scenarioId, scenarioVersion: "3", pointsDelta, sourceRevision };
}

function emptyProfile(technologyId: string) {
  return {
    ...owner,
    technologyId,
    points: 0,
    level: "novice",
    eligibleChallengeCount: 0,
    sourceRevision: 0,
    calculatedAt: NOW,
  };
}

test("both evidence loaders query the token owner's indexes, with the personal fallback", () => {
  const tenant = runPipeline(tenantIdentity, { items: [] }, { items: [] });
  assert.equal(tenant.scoreRequest["index"], "scoreEventsByOwnerTime");
  assert.deepEqual(tenant.scoreRequest["query"], {
    expression: "ownerKey = :ownerKey",
    expressionValues: { ":ownerKey": ownerKey("score-owner:v1", "acme", "user-1") },
  });
  assert.equal(tenant.runRequest["index"], "scenarioRunsByOwnerTime");
  assert.deepEqual(tenant.runRequest["query"], {
    expression: "ownerKey = :ownerKey",
    expressionValues: { ":ownerKey": ownerKey("run-owner:v1", "acme", "user-1") },
  });

  const personal = runPipeline({ sub: "user-2", groups: [] }, { items: [] }, { items: [] });
  assert.deepEqual(personal.scoreRequest["query"], {
    expression: "ownerKey = :ownerKey",
    expressionValues: {
      ":ownerKey": ownerKey("score-owner:v1", "personal:user-2", "user-2"),
    },
  });
  assert.equal((personal.profiles as { tenantId: string }[])[0]!.tenantId, "personal:user-2");
});

test("an identity without subject or with two tenants is refused before any query", () => {
  assert.throws(() => runPipeline({ groups: [] }, { items: [] }, { items: [] }), /Unauthorized/);
  assert.throws(
    () =>
      runPipeline(
        { sub: "user-1", groups: ["tenant:acme", "tenant:other"] },
        { items: [] },
        { items: [] },
      ),
    /TenantMembershipError/,
  );
});

test("the projection lists every technology and counts only eligible scenario versions", () => {
  const { profiles } = runPipeline(
    tenantIdentity,
    {
      items: [
        score("copilot-basics.guided", 150, 4),
        score("copilot-basics.challenge", 100, 5),
        score("vscode-basics.guided", 80, 2),
        score("unknown-scenario.guided", 999, 9),
      ],
    },
    {
      items: [
        run("copilot-basics.guided", "guided", true, 4),
        run("copilot-basics.challenge", "challenge", true, 5),
        run("vscode-basics.guided", "guided", false, 2),
      ],
    },
  );

  assert.deepEqual(profiles, [
    { ...emptyProfile("ide"), sourceRevision: 2 },
    {
      ...emptyProfile("ai_coding_assistant"),
      points: 250,
      level: "practitioner",
      eligibleChallengeCount: 1,
      sourceRevision: 5,
    },
    emptyProfile("cli_agent"),
    emptyProfile("source_control"),
    emptyProfile("artifact_preview"),
    emptyProfile("office_assistant"),
  ]);
});

test("evidence of another owner or beyond the projection window fails the read", () => {
  assert.throws(
    () =>
      runPipeline(
        tenantIdentity,
        { items: [{ ...score("copilot-basics.guided", 10, 1), userId: "user-other" }] },
        { items: [] },
      ),
    /SkillProfileScopeError/,
  );
  assert.throws(
    () =>
      runPipeline(
        tenantIdentity,
        { items: [] },
        { items: [{ ...run("copilot-basics.guided", "guided", true, 1), tenantId: "other" }] },
      ),
    /SkillProfileScopeError/,
  );
  assert.throws(
    () => runPipeline(tenantIdentity, { items: [], nextToken: "more" }, { items: [] }),
    /SkillProfileEvidenceWindowError/,
  );
  assert.throws(
    () => runPipeline(tenantIdentity, { items: [] }, { items: [], nextToken: "more" }),
    /SkillProfileEvidenceWindowError/,
  );
});
