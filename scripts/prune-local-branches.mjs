#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Loescht in einem lokalen Checkout die Branches gemergter und geschlossener PRs.
//
// Lokales Gegenstueck zum GitHub-Workflow "PR Branch Cleanup" (docs/29). Auf dem RMI-PC startet
// es der Jenkins-Job 80_AI_TUTOR_BRANCH_PRUNE stuendlich fuer ~/skripte/ai-tutor-lab (docs/33).
// Jenkins laedt diese eine Datei aus einem exakten main-Commit; sie importiert deshalb nur
// Node-Bordmittel.
//
// Ein lokaler Branch wird nur geloescht, wenn
//   - er nicht main oder deploy ist und in keinem Worktree ausgecheckt ist,
//   - der neueste PR mit diesem Head-Branch aus dem Repository gemergt oder geschlossen ist und
//     kein offener PR ihn nutzt,
//   - sein Stand vollstaendig im letzten PR-Head enthalten ist, also keine nur lokalen Commits hat.
// Damit geht nichts verloren: Der PR-Head bleibt auf GitHub unter refs/pull/<n>/head. Jede
// Loeschung steht mit SHA in der Restore-Datei.
//
// Aufruf:
//   node scripts/prune-local-branches.mjs [--apply] [--repo <pfad>] [--state <verzeichnis>]
//
// Ohne `--apply` laeuft es trocken und gibt nur aus, was es loeschen wuerde.

export const PRUNE_POLICY = Object.freeze({
  repository: "dimto13/ai-tutor-lab",
  protectedBranches: ["main", "deploy"],
  restoreFile: "branch-prune-restore.tsv",
});

/**
 * Entscheidet fuer einen lokalen Branch. `pulls` sind die PRs mit diesem Head-Branch aus dem
 * Repository, `isContained(sha, head)` prueft, ob der lokale Stand im PR-Head enthalten ist.
 */
export function decideLocalPrune({ branch, sha, checkedOut, pulls, isContained }) {
  const keep = (reason) => ({ remove: false, reason });
  if (PRUNE_POLICY.protectedBranches.includes(branch)) return keep("geschützter Branch");
  if (checkedOut.includes(branch)) return keep("ausgecheckt");
  if (pulls.length === 0) return keep("kein PR");
  if (pulls.some((pull) => pull.state === "OPEN")) return keep("offener PR");
  const last = [...pulls].sort((left, right) => left.number - right.number).at(-1);
  if (!isContained(sha, last.headRefOid, last.number)) {
    return keep(`Commits, die nicht in PR #${last.number} stehen`);
  }
  return { remove: true, reason: `PR #${last.number} ${last.state}`, pull: last };
}

function git(repo, args, { allowFailure = false } = {}) {
  try {
    return execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: "pipe" }).trim();
  } catch (error) {
    if (allowFailure) return null;
    throw new Error(`git ${args.join(" ")}: ${error.stderr?.trim() || error.message}`);
  }
}

function checkedOutBranches(repo) {
  return git(repo, ["worktree", "list", "--porcelain"])
    .split("\n")
    .filter((line) => line.startsWith("branch refs/heads/"))
    .map((line) => line.slice("branch refs/heads/".length));
}

function localBranches(repo) {
  const output = git(repo, [
    "for-each-ref",
    "--format=%(refname:short)%09%(objectname)",
    "refs/heads",
  ]);
  return output === ""
    ? []
    : output.split("\n").map((line) => {
        const [branch, sha] = line.split("\t");
        return { branch, sha };
      });
}

/** PRs mit diesem Head-Branch aus dem Repository selbst, nicht aus Forks. */
export function listPullsWithGh(branch) {
  const owner = PRUNE_POLICY.repository.split("/")[0];
  const output = execFileSync(
    "gh",
    [
      "pr",
      "list",
      "--repo",
      PRUNE_POLICY.repository,
      "--state",
      "all",
      "--head",
      branch,
      "--limit",
      "50",
      "--json",
      "number,state,headRefOid,headRepositoryOwner",
    ],
    { encoding: "utf8", stdio: "pipe" },
  );
  return JSON.parse(output).filter((pull) => pull.headRepositoryOwner?.login === owner);
}

// Liegt der PR-Head nicht lokal vor, wird er unter einem eigenen Ref geholt und danach entfernt.
function containedIn(repo, sha, head, number) {
  let probe = null;
  if (git(repo, ["cat-file", "-e", `${head}^{commit}`], { allowFailure: true }) === null) {
    probe = `refs/prune-check/pr-${number}`;
    git(repo, ["fetch", "--quiet", "origin", `+refs/pull/${number}/head:${probe}`]);
  }
  try {
    return git(repo, ["merge-base", "--is-ancestor", sha, head], { allowFailure: true }) !== null;
  } finally {
    if (probe) git(repo, ["update-ref", "-d", probe], { allowFailure: true });
  }
}

/** Raeumt einen Checkout auf. Ein Fehler bei einem Branch ueberspringt nur diesen. */
export function runPrune({
  repo,
  stateDir,
  apply,
  listPulls = listPullsWithGh,
  log,
  now = () => new Date(),
}) {
  git(repo, ["fetch", "--prune", "--quiet", "origin"]);
  if (apply) git(repo, ["worktree", "prune"]);
  const checkedOut = checkedOutBranches(repo);
  // Ohne beschreibbare Restore-Datei wird gar nicht erst geloescht.
  if (apply) mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const results = [];

  for (const { branch, sha } of localBranches(repo)) {
    try {
      // Fuer geschuetzte und ausgecheckte Branches steht das Ergebnis ohne GitHub-Abfrage fest.
      const settled =
        PRUNE_POLICY.protectedBranches.includes(branch) || checkedOut.includes(branch);
      const decision = decideLocalPrune({
        branch,
        sha,
        checkedOut,
        pulls: settled ? [] : listPulls(branch),
        isContained: (localSha, head, number) => containedIn(repo, localSha, head, number),
      });
      if (decision.remove && apply) {
        // Erst vermerken, dann loeschen: Scheitert das Schreiben, bleibt der Branch stehen.
        appendFileSync(
          path.join(stateDir, PRUNE_POLICY.restoreFile),
          `${now().toISOString()}\t${branch}\t${sha}\t#${decision.pull.number}\t${decision.pull.state}\n`,
          { mode: 0o600 },
        );
        git(repo, ["branch", "-D", "--quiet", branch]);
      }
      if (decision.remove) {
        log(`gelöscht ${branch} (${sha}, ${decision.reason})${apply ? "" : " [dry-run]"}`);
      } else if (decision.reason !== "geschützter Branch") {
        log(`behalten ${branch}: ${decision.reason}`);
      }
      results.push({ branch, sha, ...decision });
    } catch (error) {
      log(`FEHLER ${branch}: ${error.message}`);
      results.push({ branch, sha, remove: false, error: error.message });
    }
  }

  const deleted = results.filter((result) => result.remove).length;
  const failed = results.filter((result) => result.error).length;
  log(
    `fertig: ${deleted} gelöscht, ${results.length - deleted - failed} behalten, ${failed} Fehler${
      apply ? "" : " [dry-run]"
    }`,
  );
  return results;
}

function parseArgs(argv) {
  const options = { apply: false, repo: process.cwd(), stateDir: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--apply") {
      options.apply = true;
      continue;
    }
    if (arg !== "--repo" && arg !== "--state") throw new Error(`Unbekanntes Argument: ${arg}`);
    const value = argv[(index += 1)];
    if (!value || value.startsWith("--")) throw new Error(`${arg} braucht einen Pfad.`);
    if (arg === "--repo") options.repo = value;
    else options.stateDir = value;
  }
  options.stateDir ??= path.join(options.repo, ".git", "branch-prune");
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const results = runPrune({
    repo: options.repo,
    stateDir: options.stateDir,
    apply: options.apply,
    log: (message) => console.log(`${new Date().toISOString()} ${message}`),
  });
  if (results.some((result) => result.error)) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
