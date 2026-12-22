#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  POLICY,
  createGitHubClient,
  evaluateClosedPullRequest,
  normalizeItem,
} from "./tracker-hygiene.mjs";

// Loescht die Head-Branches geschlossener PRs.
//
// Gemergte PRs raeumt GitHub selbst ab (Repository-Einstellung `delete_branch_on_merge`); fuer sie
// ist dieses Skript nur das Sicherheitsnetz. Fuer ohne Merge geschlossene PRs gibt es keine solche
// Einstellung. Deren Branch darf erst weg, wenn der PR regelkonform abgeschlossen ist: Der
// Tracker-Hygiene-Guard oeffnet einen PR ohne Abschlussgrund wieder, und das scheitert an einem
// geloeschten Branch. Ob ein Abschlussgrund vorliegt, entscheidet deshalb dieselbe Funktion wie im
// Guard, nicht eine zweite Auslegung der Regel.
//
// Das Skript laeuft nur zeitgesteuert (`.github/workflows/pr-branch-cleanup.yml`), nie auf einem
// PR-Event: Es braucht `contents: write`, und das bekommt kein Workflow, den ein PR ausloest.
// Ein geloeschter Branch bleibt ueber `refs/pull/<n>/head` erhalten und laesst sich am PR mit
// "Restore branch" zurueckholen.
//
// Aufruf:
//   node scripts/pr-branch-cleanup.mjs [--apply]
//
// Ohne `--apply` laeuft es trocken und gibt nur aus, was es loeschen wuerde.

export const CLEANUP_POLICY = Object.freeze({
  // Werden nie geloescht, unabhaengig vom Default-Branch des Repositories.
  protectedBranches: ["main", "deploy"],
  // Dasselbe Fenster wie der stuendliche Hygiene-Sweep.
  lookbackDays: POLICY.sweepLookbackDays,
});

/**
 * Entscheidet fuer einen geschlossenen PR, ob sein Head-Branch geloescht wird. `branchSha` ist
 * der aktuelle Stand des Branches (`null`, wenn es ihn nicht mehr gibt), `openPulls` sind alle
 * offenen PRs des Repositories. Die Pruefungen laufen von "darf nie" ueber "schon erledigt" zu
 * "darf gerade nicht".
 */
export function decideBranchCleanup({
  item,
  pull,
  comments,
  branchSha,
  openPulls,
  repository,
  now,
}) {
  const branch = pull.head?.ref ?? null;
  const keep = (reason) => ({ remove: false, branch, reason });

  if (item.kind !== "pull" || item.state !== "closed") return keep("PR ist nicht geschlossen");
  if (!branch || pull.head?.repo?.full_name !== repository) {
    return keep("Branch liegt nicht in diesem Repository");
  }
  if (
    CLEANUP_POLICY.protectedBranches.includes(branch) ||
    branch === pull.base?.repo?.default_branch
  ) {
    return keep("geschützter Branch");
  }
  if (branchSha === null) return keep("Branch ist bereits gelöscht");
  if (!item.merged) {
    if (item.labels.includes(POLICY.violationLabel)) return keep("offener Hygiene-Verstoß");
    if (now - Date.parse(item.closedAt) < POLICY.graceSeconds * 1000) {
      return keep("Karenzzeit läuft");
    }
    if (evaluateClosedPullRequest(item, { comments }) !== null) return keep("Abschlussgrund fehlt");
  }
  if (branchSha !== pull.head.sha) return keep("Branch hat Commits nach dem Schließen");
  if (
    openPulls.some((open) => open.head?.repo?.full_name === repository && open.head?.ref === branch)
  ) {
    return keep("Branch ist Head eines offenen PRs");
  }
  if (openPulls.some((open) => open.base?.ref === branch)) {
    return keep("Branch ist Basis eines offenen PRs");
  }
  return {
    remove: true,
    branch,
    reason: item.merged ? "gemergt" : "mit Abschlussgrund geschlossen",
  };
}

function isGoneError(error) {
  // DELETE auf einen nicht (mehr) vorhandenen Ref antwortet mit 422 "Reference does not exist".
  // Andere 422, etwa ein verweigertes Loeschen, sind echte Fehler und bleiben sichtbar.
  return (
    error.status === 404 ||
    (error.status === 422 && /reference does not exist/i.test(error.message ?? ""))
  );
}

/** Prueft alle kuerzlich aktualisierten geschlossenen PRs und loescht, was die Regeln erlauben. */
export async function runCleanup(client, context) {
  const now = context.now ?? Date.now();
  const since = new Date(now - CLEANUP_POLICY.lookbackDays * 24 * 60 * 60 * 1000).toISOString();
  const closed = (await client.listItems({ state: "closed", since }))
    .filter((raw) => raw.pull_request)
    .sort((left, right) => left.number - right.number);
  if (closed.length === 0) return [];
  const openPulls = await client.listPulls({ state: "open" });

  // Ein Fehler bei einem PR ueberspringt nur diesen, vor jeder Loeschung; der Lauf meldet sich am
  // Ende als fehlerhaft.
  const results = [];
  for (const raw of closed) {
    let item = normalizeItem(raw);
    try {
      const pull = await client.getPull(item.number);
      // Ob gemergt wurde, sagt das vollstaendige PR-Objekt, nicht der Eintrag der Issue-Liste.
      item = { ...item, merged: Boolean(pull.merged_at) };
      const comments = item.merged ? [] : await client.listComments(item.number);
      const sameRepository = pull.head?.repo?.full_name === context.repository;
      const branchSha =
        sameRepository && pull.head?.ref ? await client.getBranchSha(pull.head.ref) : null;
      const decision = decideBranchCleanup({
        item,
        pull,
        comments,
        branchSha,
        openPulls,
        repository: context.repository,
        now,
      });
      const actions = [];
      if (decision.remove) {
        actions.push(`Branch ${decision.branch} löschen (${decision.reason})`);
        if (context.apply) {
          try {
            await client.deleteBranch(decision.branch);
          } catch (error) {
            if (!isGoneError(error)) throw error;
          }
        }
      }
      if (actions.length > 0 || context.verbose) {
        context.log(
          `#${item.number} ${decision.branch ?? "?"}: ${
            decision.remove ? actions.join(", ") : `behalten, ${decision.reason}`
          }${context.apply ? "" : " [dry-run]"}`,
        );
      }
      results.push({ item, decision, actions });
    } catch (error) {
      context.log(`#${item.number}: übersprungen, ${error.message}`);
      results.push({ item, decision: null, actions: [], error: error.message });
    }
  }
  return results;
}

function parseArgs(argv) {
  const options = { apply: false };
  for (const arg of argv) {
    if (arg === "--apply") options.apply = true;
    else throw new Error(`Unbekanntes Argument: ${arg}`);
  }
  return options;
}

function writeSummary(results, apply) {
  const lines = results
    .filter((result) => result.actions.length > 0 || result.error)
    .map(
      (result) =>
        `- #${result.item.number} ${result.item.title}: ${
          result.error ? `übersprungen (${result.error})` : result.actions.join(", ")
        }`,
    );
  const summary = [
    `## PR-Branches aufräumen${apply ? "" : " (dry-run)"}`,
    "",
    lines.length > 0 ? lines.join("\n") : "Kein Branch zu löschen.",
    "",
  ].join("\n");
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  console.log(summary);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const repository = process.env.GITHUB_REPOSITORY;
  const client = createGitHubClient({
    repository,
    token: process.env.GITHUB_TOKEN,
    apiUrl: process.env.GITHUB_API_URL,
  });
  const results = await runCleanup(client, {
    apply: options.apply,
    repository,
    verbose: true,
    log: (message) => console.log(message),
  });
  writeSummary(results, options.apply);
  if (results.some((result) => result.error)) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
