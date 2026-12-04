import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  CLEANUP_POLICY,
  decideBranchCleanup,
  runCleanup,
} from "../../scripts/pr-branch-cleanup.mjs";
import { POLICY, normalizeItem } from "../../scripts/tracker-hygiene.mjs";

// Das Aufraeumen loescht Branches auf dem Remote. Diese Tests halten fest, wann es das darf, und
// pruefen den Ablauf gegen ein In-Memory-Repository: entscheidend ist, welche Branches geloescht
// werden, und genau das ist hier vollstaendig beobachtbar.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const repository = "owner/repo";
const closedAt = "2026-11-03T10:00:00Z";
const later = Date.parse("2026-11-03T12:00:00Z");

type Raw = {
  number: number;
  title?: string;
  state: "open" | "closed";
  labels?: string[];
  body?: string;
  closed_at?: string | null;
  pull_request?: { merged_at: string | null };
};

type Pull = {
  number: number;
  merged_at?: string | null;
  head: { ref: string; sha: string; repo: { full_name: string } | null };
  base: { ref: string; repo: { default_branch: string } };
};

function closedPull(overrides: Partial<Raw> & { number: number }): Raw {
  return {
    state: "closed",
    labels: [],
    body: "",
    title: `PR ${overrides.number}`,
    closed_at: closedAt,
    pull_request: { merged_at: null },
    ...overrides,
  };
}

function mergedPull(number: number): Raw {
  return closedPull({ number, pull_request: { merged_at: closedAt } });
}

function pullFor(number: number, branch: string, overrides: Partial<Pull["head"]> = {}): Pull {
  return {
    number,
    head: { ref: branch, sha: `sha-${number}`, repo: { full_name: repository }, ...overrides },
    base: { ref: "main", repo: { default_branch: "main" } },
  };
}

function decide(
  raw: Raw,
  pull: Pull,
  overrides: Partial<{
    comments: { body: string }[];
    branchSha: string | null;
    openPulls: Pull[];
    now: number;
  }> = {},
) {
  return decideBranchCleanup({
    item: normalizeItem(raw),
    pull,
    comments: [],
    branchSha: pull.head.sha,
    openPulls: [],
    repository,
    now: later,
    ...overrides,
  });
}

const superseded = closedPull({ number: 12, labels: ["superseded"] });
const supersededComment = [{ body: "Superseded by #13" }];

// --- Entscheidung ---------------------------------------------------------------------------

test("ein gemergter PR gibt seinen Branch frei, ohne Abschlussgrund und ohne Karenzzeit", () => {
  const decision = decide(mergedPull(10), pullFor(10, "chat1/10-fix"), {
    now: Date.parse(closedAt),
  });
  assert.deepEqual(decision, { remove: true, branch: "chat1/10-fix", reason: "gemergt" });
});

test("ein ohne Merge geschlossener PR gibt seinen Branch erst mit Abschlussgrund frei", () => {
  const pull = pullFor(12, "chat3/12-alt");
  assert.equal(decide(superseded, pull, { comments: supersededComment }).remove, true);
  assert.equal(decide(closedPull({ number: 12, labels: ["wontfix"] }), pull).remove, true);

  // Ohne Grund oeffnet der Hygiene-Guard den PR wieder; das braucht den Branch.
  assert.deepEqual(decide(closedPull({ number: 12 }), pull), {
    remove: false,
    branch: "chat3/12-alt",
    reason: "Abschlussgrund fehlt",
  });
  // `superseded` ohne Verweis ist fuer den Guard ebenfalls ein Verstoss.
  assert.equal(decide(superseded, pull).reason, "Abschlussgrund fehlt");
});

test("ein offener Hygiene-Verstoss und die Karenzzeit halten den Branch", () => {
  const pull = pullFor(12, "chat3/12-alt");
  const flagged = closedPull({ number: 12, labels: ["wontfix", POLICY.violationLabel] });
  assert.equal(decide(flagged, pull).reason, "offener Hygiene-Verstoß");

  const justClosed = Date.parse(closedAt) + (POLICY.graceSeconds - 1) * 1000;
  assert.equal(
    decide(superseded, pull, { comments: supersededComment, now: justClosed }).reason,
    "Karenzzeit läuft",
  );
});

test("main, deploy, der Default-Branch und Fork-Branches werden nie geloescht", () => {
  for (const branch of CLEANUP_POLICY.protectedBranches) {
    assert.equal(decide(mergedPull(10), pullFor(10, branch)).reason, "geschützter Branch");
  }
  const otherDefault = {
    ...pullFor(10, "trunk"),
    base: { ref: "trunk", repo: { default_branch: "trunk" } },
  };
  assert.equal(decide(mergedPull(10), otherDefault).reason, "geschützter Branch");

  const fork = pullFor(10, "feature", { repo: { full_name: "someone/fork" } });
  assert.equal(decide(mergedPull(10), fork).reason, "Branch liegt nicht in diesem Repository");
  const deletedFork = pullFor(10, "feature", { repo: null });
  assert.equal(decide(mergedPull(10), deletedFork).remove, false);
});

test("neuere Commits und offene PRs auf dem Branch halten ihn", () => {
  const pull = pullFor(10, "owner/10-fix");
  assert.equal(
    decide(mergedPull(10), pull, { branchSha: "neuer" }).reason,
    "Branch hat Commits nach dem Schließen",
  );
  assert.equal(
    decide(mergedPull(10), pull, { openPulls: [pullFor(11, "owner/10-fix")] }).reason,
    "Branch ist Head eines offenen PRs",
  );
  const stacked = {
    ...pullFor(11, "owner/11-next"),
    base: { ref: "owner/10-fix", repo: { default_branch: "main" } },
  };
  assert.equal(
    decide(mergedPull(10), pull, { openPulls: [stacked] }).reason,
    "Branch ist Basis eines offenen PRs",
  );
  // Ein gleichnamiger Branch in einem Fork ist ein anderer Branch.
  const forkHead = pullFor(11, "owner/10-fix", { repo: { full_name: "someone/fork" } });
  assert.equal(decide(mergedPull(10), pull, { openPulls: [forkHead] }).remove, true);
});

test("ein bereits geloeschter Branch braucht nichts mehr", () => {
  assert.equal(
    decide(mergedPull(10), pullFor(10, "owner/10-fix"), { branchSha: null }).reason,
    "Branch ist bereits gelöscht",
  );
});

// --- Ablauf ---------------------------------------------------------------------------------

function fakeRepository(items: Raw[], pulls: Pull[], options: { openPulls?: Pull[] } = {}) {
  const branches = new Map(pulls.map((pull) => [pull.head.ref, pull.head.sha]));
  const comments = new Map<number, { body: string }[]>();
  const deletes: string[] = [];
  const client = {
    listItems: async (params: Record<string, string>) =>
      items.filter((item) => item.state === params.state),
    listPulls: async () => options.openPulls ?? [],
    getPull: async (number: number) => {
      const pull = pulls.find((candidate) => candidate.number === number);
      if (!pull) throw Object.assign(new Error("HTTP 502"), { status: 502 });
      // Wie bei GitHub traegt das PR-Objekt den Merge-Zeitpunkt selbst.
      const listed = items.find((item) => item.number === number)?.pull_request?.merged_at ?? null;
      return {
        ...structuredClone(pull),
        merged_at: pull.merged_at === undefined ? listed : pull.merged_at,
      };
    },
    listComments: async (number: number) => comments.get(number) ?? [],
    getBranchSha: async (branch: string) => branches.get(branch) ?? null,
    deleteBranch: async (branch: string) => {
      deletes.push(branch);
      if (!branches.delete(branch)) {
        throw Object.assign(new Error("Reference does not exist"), { status: 422 });
      }
    },
  };
  return { client, branches, comments, deletes };
}

function context(overrides: Record<string, unknown> = {}) {
  const logs: string[] = [];
  return {
    logs,
    value: {
      apply: true,
      repository,
      now: later,
      log: (message: string) => logs.push(message),
      ...overrides,
    },
  };
}

test("der Lauf loescht nur freigegebene Branches geschlossener PRs", async () => {
  const repo = fakeRepository(
    [
      mergedPull(10),
      closedPull({ number: 11 }),
      superseded,
      { number: 14, state: "closed", labels: ["wontfix"], closed_at: closedAt },
    ],
    [pullFor(10, "chat1/10-fix"), pullFor(11, "chat2/11-offen"), pullFor(12, "chat3/12-alt")],
  );
  repo.comments.set(12, supersededComment);
  const { value } = context();
  const results = await runCleanup(repo.client, value);

  assert.deepEqual(repo.deletes, ["chat1/10-fix", "chat3/12-alt"]);
  assert.deepEqual([...repo.branches.keys()], ["chat2/11-offen"]);
  // Ein geschlossenes Issue (#14) ist kein PR und wird gar nicht erst angefragt.
  assert.deepEqual(
    results.map((result) => result.item.number),
    [10, 11, 12],
  );
});

test("der Merge-Status kommt aus dem PR-Objekt, nicht aus der Issue-Liste", async () => {
  // Die Issue-Liste fuehrt #10 noch als ungemergt, das PR-Objekt ist massgeblich.
  const repo = fakeRepository(
    [closedPull({ number: 10 }), mergedPull(11)],
    [
      { ...pullFor(10, "chat1/10-fix"), merged_at: closedAt },
      { ...pullFor(11, "chat1/11-fix"), merged_at: null },
    ],
  );
  const { value } = context();
  const results = await runCleanup(repo.client, value);

  assert.deepEqual(repo.deletes, ["chat1/10-fix"]);
  assert.equal(results[0]?.decision?.reason, "gemergt");
  assert.equal(results[1]?.decision?.reason, "Abschlussgrund fehlt");
});

test("ohne --apply wird nichts geloescht", async () => {
  const repo = fakeRepository([mergedPull(10)], [pullFor(10, "chat1/10-fix")]);
  const { value, logs } = context({ apply: false });
  await runCleanup(repo.client, value);
  assert.deepEqual(repo.deletes, []);
  assert.match(logs.join("\n"), /chat1\/10-fix löschen.*\[dry-run\]/);
});

test("ein zwischenzeitlich geloeschter Branch und ein Fehler bei einem PR stoppen den Lauf nicht", async () => {
  const repo = fakeRepository(
    [mergedPull(9), mergedPull(10), mergedPull(11)],
    [pullFor(10, "chat1/10-fix"), pullFor(11, "chat1/11-fix")],
  );
  // GitHub hat den Branch von #10 zwischen Lesen und Loeschen selbst entfernt.
  repo.client.getBranchSha = async (branch: string) =>
    branch === "chat1/10-fix" ? "sha-10" : (repo.branches.get(branch) ?? null);
  repo.branches.delete("chat1/10-fix");
  const { value } = context();
  const results = await runCleanup(repo.client, value);

  assert.equal(results.find((result) => result.item.number === 9)?.error, "HTTP 502");
  assert.equal(results.find((result) => result.item.number === 10)?.error, undefined);
  assert.deepEqual(repo.deletes, ["chat1/10-fix", "chat1/11-fix"]);
});

test("ein verweigertes Loeschen gilt nicht als erledigt", async () => {
  const repo = fakeRepository([mergedPull(10)], [pullFor(10, "chat1/10-fix")]);
  repo.client.deleteBranch = async () => {
    throw Object.assign(new Error("HTTP 422: Cannot delete this protected branch"), {
      status: 422,
    });
  };
  const { value } = context();
  const [result] = await runCleanup(repo.client, value);
  assert.match(result?.error ?? "", /protected branch/);
});

// --- Workflow-Vertrag -----------------------------------------------------------------------

test("der Aufraeum-Workflow hat Schreibrechte nur ohne PR-Trigger", () => {
  const workflow = readFileSync(path.join(root, ".github/workflows/pr-branch-cleanup.yml"), "utf8");
  const triggerBlock = workflow.match(/^on:\n((?:[ #].*\n|\n)*)/m)?.[1] ?? "";
  const triggers = [...triggerBlock.matchAll(/^ {2}([\w-]+):/gm)].map((match) => match[1]);
  assert.deepEqual(triggers, ["schedule", "workflow_dispatch"]);
  assert.match(workflow, /contents:\s*write/);
  assert.doesNotMatch(workflow, /pull_request/);
  assert.doesNotMatch(workflow, /\bref:/);
  assert.doesNotMatch(workflow, /npm (ci|install)/);
  assert.match(workflow, /node scripts\/pr-branch-cleanup\.mjs --apply/);
});
