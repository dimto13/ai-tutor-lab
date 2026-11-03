import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { PRUNE_POLICY, decideLocalPrune, runPrune } from "../../scripts/prune-local-branches.mjs";

// Das Aufraeumen loescht lokale Branches. Diese Tests laufen gegen echte Git-Repositories in einem
// temporaeren Verzeichnis, damit Worktree-Erkennung, Enthaltensein im PR-Head und das Nachladen
// eines nur auf dem Remote liegenden PR-Heads genau so geprueft werden, wie sie auf dem RMI-PC
// laufen. Nur GitHub selbst ist durch eine feste PR-Liste ersetzt.

type Pull = { number: number; state: string; headRefOid: string };

// Eigene, leere Git-Konfiguration: keine Hooks, keine Signatur, keine globalen Einstellungen.
const sandbox = mkdtempSync(path.join(tmpdir(), "prune-local-branches-"));
const emptyConfig = path.join(sandbox, "gitconfig");
writeFileSync(emptyConfig, "");
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
});
test.after(() => rmSync(sandbox, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

function commit(cwd: string, message: string): string {
  git(cwd, "commit", "--quiet", "--allow-empty", "-m", message);
  return git(cwd, "rev-parse", "HEAD");
}

/** Origin, Arbeits-Checkout und ein zweiter Klon, der PR-Heads nur auf dem Remote ablegt. */
function fixture(name: string) {
  const root = mkdtempSync(path.join(sandbox, `${name}-`));
  const origin = path.join(root, "origin.git");
  const work = path.join(root, "work");
  const other = path.join(root, "other");
  git(root, "init", "--quiet", "--bare", "-b", "main", origin);
  git(root, "clone", "--quiet", origin, work);
  const base = commit(work, "base");
  git(work, "push", "--quiet", "origin", "main");
  git(work, "branch", "deploy");
  git(root, "clone", "--quiet", origin, other);
  return { root, origin, work, other, base };
}

function branches(cwd: string): string[] {
  return git(cwd, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n");
}

const contained = () => true;

// --- Entscheidung ---------------------------------------------------------------------------

test("main, deploy und ausgecheckte Branches bleiben ohne GitHub-Abfrage", () => {
  for (const branch of PRUNE_POLICY.protectedBranches) {
    const decision = decideLocalPrune({
      branch,
      sha: "a",
      checkedOut: [],
      pulls: [],
      isContained: contained,
    });
    assert.deepEqual(decision, { remove: false, reason: "geschützter Branch" });
  }
  const decision = decideLocalPrune({
    branch: "chat1/1-fix",
    sha: "a",
    checkedOut: ["chat1/1-fix"],
    pulls: [{ number: 1, state: "MERGED", headRefOid: "a" }],
    isContained: contained,
  });
  assert.equal(decision.reason, "ausgecheckt");
});

test("ohne PR oder mit offenem PR bleibt der Branch", () => {
  const base = { branch: "chat1/1-fix", sha: "a", checkedOut: [], isContained: contained };
  assert.equal(decideLocalPrune({ ...base, pulls: [] }).reason, "kein PR");
  // Ein wiederverwendeter Branch-Name mit neuem offenem PR zaehlt, auch neben einem alten.
  const pulls: Pull[] = [
    { number: 1, state: "CLOSED", headRefOid: "a" },
    { number: 2, state: "OPEN", headRefOid: "b" },
  ];
  assert.equal(decideLocalPrune({ ...base, pulls }).reason, "offener PR");
});

test("massgeblich ist der neueste PR, und nur ein enthaltener Stand wird geloescht", () => {
  const pulls: Pull[] = [
    { number: 9, state: "MERGED", headRefOid: "neu" },
    { number: 3, state: "CLOSED", headRefOid: "alt" },
  ];
  const seen: string[] = [];
  const decision = decideLocalPrune({
    branch: "chat1/1-fix",
    sha: "a",
    checkedOut: [],
    pulls,
    isContained: (_sha: string, head: string) => {
      seen.push(head);
      return true;
    },
  });
  assert.deepEqual(seen, ["neu"]);
  assert.equal(decision.remove, true);
  assert.equal(decision.reason, "PR #9 MERGED");

  const kept = decideLocalPrune({
    branch: "chat1/1-fix",
    sha: "a",
    checkedOut: [],
    pulls,
    isContained: () => false,
  });
  assert.deepEqual(kept, { remove: false, reason: "Commits, die nicht in PR #9 stehen" });
});

// --- Lauf gegen echte Repositories ----------------------------------------------------------

test("der Lauf loescht nur Branches, deren Stand im erledigten PR steht", () => {
  const repo = fixture("run");
  const pulls = new Map<string, Pull[]>();

  // Gemergt, lokal identisch mit dem PR-Head.
  git(repo.work, "switch", "--quiet", "-c", "chat1/1-merged");
  const merged = commit(repo.work, "merged");
  pulls.set("chat1/1-merged", [{ number: 1, state: "MERGED", headRefOid: merged }]);

  // Geschlossen, lokal mit einem Commit, der nie im PR stand.
  git(repo.work, "switch", "--quiet", "-c", "chat2/2-local-extra", repo.base);
  const prHead = commit(repo.work, "pr head");
  commit(repo.work, "nur lokal");
  pulls.set("chat2/2-local-extra", [{ number: 2, state: "CLOSED", headRefOid: prHead }]);

  // Offener PR und Branch ohne PR.
  git(repo.work, "branch", "chat3/3-open", repo.base);
  pulls.set("chat3/3-open", [{ number: 3, state: "OPEN", headRefOid: repo.base }]);
  git(repo.work, "branch", "spike/no-pr", repo.base);

  // Gemergt, aber in einem verlinkten Worktree ausgecheckt.
  git(repo.work, "branch", "chat1/4-worktree", repo.base);
  pulls.set("chat1/4-worktree", [{ number: 4, state: "MERGED", headRefOid: repo.base }]);
  git(repo.work, "worktree", "add", "--quiet", path.join(repo.root, "wt"), "chat1/4-worktree");

  // Gemergt; der PR-Head liegt nur auf dem Remote unter refs/pull/5/head.
  git(repo.other, "switch", "--quiet", "-c", "tmp");
  const remoteHead = commit(repo.other, "nur auf dem Remote");
  git(repo.other, "push", "--quiet", "origin", "HEAD:refs/pull/5/head");
  git(repo.work, "branch", "chat2/5-remote-head", repo.base);
  pulls.set("chat2/5-remote-head", [{ number: 5, state: "MERGED", headRefOid: remoteHead }]);

  git(repo.work, "switch", "--quiet", "main");
  const stateDir = path.join(repo.root, "state");
  const queried: string[] = [];
  const logs: string[] = [];
  const results = runPrune({
    repo: repo.work,
    stateDir,
    apply: true,
    listPulls: (branch: string) => {
      queried.push(branch);
      return pulls.get(branch) ?? [];
    },
    log: (message: string) => logs.push(message),
    now: () => new Date("2026-11-03T16:00:00Z"),
  });

  assert.deepEqual(branches(repo.work).sort(), [
    "chat1/4-worktree",
    "chat2/2-local-extra",
    "chat3/3-open",
    "deploy",
    "main",
    "spike/no-pr",
  ]);
  assert.deepEqual(
    results
      .filter((result) => result.remove)
      .map((result) => result.branch)
      .sort(),
    ["chat1/1-merged", "chat2/5-remote-head"],
  );
  // Ausgecheckte und geschuetzte Branches brauchen keine GitHub-Abfrage.
  assert.ok(!queried.includes("chat1/4-worktree"));
  assert.ok(!queried.includes("main") && !queried.includes("deploy"));
  // Der nachgeladene PR-Head hinterlaesst keinen Hilfs-Ref.
  assert.equal(git(repo.work, "for-each-ref", "refs/prune-check"), "");

  const restore = readFileSync(path.join(stateDir, PRUNE_POLICY.restoreFile), "utf8");
  assert.equal(
    restore,
    [
      `2026-11-03T16:00:00.000Z\tchat1/1-merged\t${merged}\t#1\tMERGED`,
      `2026-11-03T16:00:00.000Z\tchat2/5-remote-head\t${repo.base}\t#5\tMERGED`,
      "",
    ].join("\n"),
  );
  assert.match(logs.at(-1) ?? "", /fertig: 2 gelöscht, 6 behalten, 0 Fehler$/);
});

test("ohne --apply wird nichts geloescht und keine Restore-Datei geschrieben", () => {
  const repo = fixture("dry");
  git(repo.work, "branch", "chat1/1-merged", repo.base);
  const stateDir = path.join(repo.root, "state");
  const logs: string[] = [];
  runPrune({
    repo: repo.work,
    stateDir,
    apply: false,
    listPulls: () => [{ number: 1, state: "MERGED", headRefOid: repo.base }],
    log: (message: string) => logs.push(message),
  });
  assert.ok(branches(repo.work).includes("chat1/1-merged"));
  assert.throws(() => readFileSync(path.join(stateDir, PRUNE_POLICY.restoreFile)));
  assert.match(logs.join("\n"), /gelöscht chat1\/1-merged .*\[dry-run\]/);
});

test("ein Fehler bei einem Branch ueberspringt nur diesen", () => {
  const repo = fixture("error");
  git(repo.work, "branch", "chat1/1-broken", repo.base);
  git(repo.work, "branch", "chat1/2-merged", repo.base);
  const results = runPrune({
    repo: repo.work,
    stateDir: path.join(repo.root, "state"),
    apply: true,
    listPulls: (branch: string) => {
      if (branch === "chat1/1-broken") throw new Error("gh: HTTP 502");
      return [{ number: 2, state: "MERGED", headRefOid: repo.base }];
    },
    log: () => {},
  });
  assert.equal(results.find((result) => result.branch === "chat1/1-broken")?.error, "gh: HTTP 502");
  assert.ok(branches(repo.work).includes("chat1/1-broken"));
  assert.ok(!branches(repo.work).includes("chat1/2-merged"));
});

test("ohne Restore-Eintrag wird nicht geloescht", () => {
  const repo = fixture("restore");
  git(repo.work, "branch", "chat1/1-merged", repo.base);
  const listPulls = () => [{ number: 1, state: "MERGED", headRefOid: repo.base }];

  // Der Eintrag laesst sich nicht schreiben: Der Branch bleibt, der Lauf meldet den Fehler.
  const stateDir = path.join(repo.root, "state");
  mkdirSync(path.join(stateDir, PRUNE_POLICY.restoreFile), { recursive: true });
  const [result] = runPrune({
    repo: repo.work,
    stateDir,
    apply: true,
    listPulls,
    log: () => {},
  }).filter((entry) => entry.branch === "chat1/1-merged");
  assert.match(result?.error ?? "", /EISDIR/);
  assert.ok(branches(repo.work).includes("chat1/1-merged"));

  // Das State-Verzeichnis selbst fehlt und ist nicht anlegbar: Es wird gar nicht erst geprueft.
  const blocked = path.join(repo.root, "blocked");
  writeFileSync(blocked, "");
  assert.throws(() =>
    runPrune({
      repo: repo.work,
      stateDir: path.join(blocked, "state"),
      apply: true,
      listPulls,
      log: () => {},
    }),
  );
  assert.ok(branches(repo.work).includes("chat1/1-merged"));
});

test("ein Pfad-Argument ohne Wert bricht ab, statt still auf den Standard zu fallen", () => {
  for (const args of [["--state"], ["--repo"], ["--state", "--apply"]]) {
    const run = spawnSync(process.execPath, ["scripts/prune-local-branches.mjs", ...args], {
      encoding: "utf8",
    });
    assert.equal(run.status, 1, args.join(" "));
    assert.match(run.stderr, /braucht einen Pfad/);
  }
});

// --- Jenkins-Job ----------------------------------------------------------------------------

test("der Jenkins-Job laeuft nur auf rmi, stuendlich und mit Skript aus einem exakten Ref", () => {
  const invalid = spawnSync(
    process.execPath,
    ["scripts/jenkins-branch-prune-config.mjs", "feature;bad"],
    {
      encoding: "utf8",
    },
  );
  assert.equal(invalid.status, 1);

  const valid = spawnSync(process.execPath, ["scripts/jenkins-branch-prune-config.mjs"], {
    encoding: "utf8",
  });
  assert.equal(valid.status, 0);
  const config = valid.stdout;
  assert.match(config, /<defaultValue>main<\/defaultValue>/);
  assert.match(config, /<spec>H \* \* \* \*<\/spec>/);
  assert.match(config, /<concurrentBuild>false<\/concurrentBuild>/);
  assert.match(config, /BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=8 rmi/);
  assert.match(config, /\[\[ "\$\(hostname\)" == rmi \]\] \|\| \{ echo RMI_ONLY; exit 1; \}/);
  assert.match(config, /contents\/scripts\/prune-local-branches\.mjs -f "ref=\$script_sha"/);
  assert.match(config, /mktemp --suffix=\.mjs/);
  assert.match(
    config,
    /--apply --repo \/home\/tobi\/skripte\/ai-tutor-lab --state "\$state_dir" &lt;\/dev\/null/,
  );
  // bash liest das Remote-Skript von stdin; jeder gh-Aufruf darin liest von /dev/null.
  for (const line of config.split("\n").filter((entry) => /\bgh api\b/.test(entry))) {
    assert.match(line, /--jq \.\w+ &lt;\/dev\/null/, line);
  }
  // Die Worker-Checkouts aus docs/31 sind Evidence und kein Ziel des Aufraeumens.
  assert.doesNotMatch(config, /workspaces/);
  assert.doesNotMatch(config, /\bmsi\b|\/media\/tobi\/|\.bashrc/);
});
