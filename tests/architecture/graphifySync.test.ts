import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  GRAPHIFY_PACKAGE,
  GRAPHIFY_PINNED_VERSION,
  buildSafeEnv,
  isForbiddenPath,
  parseGitStatusPorcelainZ,
} from "../../scripts/graphify-sync.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const cli = path.join(root, "scripts/graphify-sync.mjs");

const baseGitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "Graphify Test",
  GIT_AUTHOR_EMAIL: "graphify-test@example.invalid",
  GIT_COMMITTER_NAME: "Graphify Test",
  GIT_COMMITTER_EMAIL: "graphify-test@example.invalid",
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: baseGitEnv }).trim();
}

function createFakeGraphifyBinary(
  dir: string,
  options: {
    version?: string;
    leakForbiddenPath?: string | null;
    writeCorruptGraph?: boolean;
    failExtract?: boolean;
    mutateFileDuringExtract?: { path: string; content: string } | null;
  } = {},
) {
  const version = options.version ?? GRAPHIFY_PINNED_VERSION;
  const logPath = path.join(dir, "fake-graphify-calls.jsonl");
  const binPath = path.join(dir, "fake-graphify");
  const script = `#!/usr/bin/env node
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const leakedKeys = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GRAPHIFY_API_KEY",
].filter((key) => Boolean(process.env[key]));

appendFileSync(
  ${JSON.stringify(logPath)},
  JSON.stringify({ args, leakedKeys, cwd: process.cwd() }) + "\\n",
);

if (args[0] === "--version") {
  process.stdout.write("graphify ${version}\\n");
  process.exit(0);
}

if (args[0] === "extract") {
  if (${JSON.stringify(Boolean(options.failExtract))}) {
    process.stderr.write("simulated extract failure\\n");
    process.exit(1);
  }
  const outIdx = args.indexOf("--out");
  const outRoot = outIdx >= 0 ? args[outIdx + 1] : process.cwd();
  const outDir = path.join(outRoot, "graphify-out");
  mkdirSync(outDir, { recursive: true });
  if (${JSON.stringify(Boolean(options.writeCorruptGraph))}) {
    writeFileSync(path.join(outDir, "graph.json"), "{ not valid json", "utf8");
    process.exit(0);
  }
  const mutation = ${JSON.stringify(options.mutateFileDuringExtract ?? null)};
  if (mutation) {
    writeFileSync(mutation.path, mutation.content, "utf8");
  }
  const nodes = [
    {
      id: "src_index_hello",
      label: "hello()",
      source_file: "src/index.ts",
      source_location: "L1",
      community: 0,
    },
  ];
  const manifest = { "src/index.ts": "hash-1" };
  const leak = ${JSON.stringify(options.leakForbiddenPath ?? null)};
  if (leak) {
    nodes.push({
      id: "leaked_secret",
      label: "secret",
      source_file: leak,
      source_location: "L1",
      community: 1,
    });
    manifest[leak] = "hash-leak";
  }
  writeFileSync(
    path.join(outDir, "graph.json"),
    JSON.stringify({ directed: true, nodes, links: [] }, null, 2),
    "utf8",
  );
  writeFileSync(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  process.exit(0);
}

if (args[0] === "god-nodes" || args[0] === "def") {
  const graphIdx = args.indexOf("--graph");
  const graphPath = graphIdx >= 0 ? args[graphIdx + 1] : "";
  process.stdout.write("OK:" + args[0] + ":" + graphPath + "\\n");
  process.exit(0);
}

process.stderr.write("unexpected command: " + args.join(" ") + "\\n");
process.exit(2);
`;
  writeFileSync(binPath, script, "utf8");
  chmodSync(binPath, 0o755);
  return { binPath, logPath };
}

type Fixture = { dir: string; repo: string };

function createRepoFixture(): Fixture {
  const dir = mkdtempSync(path.join(os.tmpdir(), "graphify-sync-"));
  const repo = path.join(dir, "repo");
  mkdirSync(path.join(repo, "src"), { recursive: true });

  execFileSync("git", ["init", "--initial-branch=main", repo], { env: baseGitEnv });
  writeFileSync(
    path.join(repo, ".gitignore"),
    [".graphify-cache/", "graphify-out/", ".env", "apps/web/e2e/live/", "*.log", ""].join("\n"),
  );
  writeFileSync(
    path.join(repo, ".graphifyignore"),
    [".graphify-cache/", ".env", "apps/web/e2e/live/", "package-lock.json", ""].join("\n"),
  );
  writeFileSync(path.join(repo, "src/index.ts"), "export function hello() { return 1; }\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "init");

  return { dir, repo };
}

function withRepoFixture(body: (fixture: Fixture) => void) {
  const fixture = createRepoFixture();
  try {
    body(fixture);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
}

function runSyncCli(
  cwd: string,
  args: string[],
  extraEnv: Record<string, string | undefined> = {},
) {
  const env = { ...baseGitEnv, ...extraEnv };
  for (const [k, v] of Object.entries(extraEnv)) {
    if (v === undefined) delete env[k];
  }
  const res = spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: "utf8",
    env,
  });
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function readCalls(logPath: string) {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test("wiederholtes Setup ist idempotent, erzwingt --code-only und strippt LLM-API-Keys", () => {
  withRepoFixture(({ dir, repo }) => {
    const fake = createFakeGraphifyBinary(dir);
    const env = {
      GRAPHIFY_BIN: fake.binPath,
      OPENAI_API_KEY: "sk-must-never-reach-graphify",
      ANTHROPIC_API_KEY: "sk-ant-must-never-reach-graphify",
      GEMINI_API_KEY: "gem-must-never-reach-graphify",
    };

    const first = runSyncCli(repo, ["sync", "--json"], env);
    assert.equal(first.status, 0, first.stderr);
    const firstJson = JSON.parse(first.stdout);
    assert.equal(firstJson.action, "CREATED");
    assert.equal(firstJson.state, "FRESH");
    assert.equal(firstJson.pinnedVersion, GRAPHIFY_PINNED_VERSION);

    const second = runSyncCli(repo, ["sync", "--json"], env);
    assert.equal(second.status, 0, second.stderr);
    const secondJson = JSON.parse(second.stdout);
    assert.equal(secondJson.action, "UNCHANGED");
    assert.equal(secondJson.state, "FRESH");

    const calls = readCalls(fake.logPath);
    const extractCalls = calls.filter((entry) => entry.args[0] === "extract");
    assert.equal(
      extractCalls.length,
      1,
      "Idempotenter zweiter Sync darf extract nicht wiederholen",
    );
    assert.ok(extractCalls[0].args.includes("--code-only"));
    assert.deepEqual(extractCalls[0].leakedKeys, []);

    const query = runSyncCli(repo, ["query", "god-nodes", "--top", "5"], env);
    assert.equal(query.status, 0, query.stderr);
    assert.match(query.stdout, /^OK:god-nodes:/);
    assert.ok(query.stdout.includes(".graphify-cache/graphify-out/graph.json"));
  });
});

test("neuer Commit markiert Graph als STALE, blockiert Query und aktualisiert bei Sync", () => {
  withRepoFixture(({ dir, repo }) => {
    const fake = createFakeGraphifyBinary(dir);
    const env = { GRAPHIFY_BIN: fake.binPath };

    assert.equal(runSyncCli(repo, ["sync"], env).status, 0);
    assert.equal(runSyncCli(repo, ["status"], env).status, 0);

    writeFileSync(path.join(repo, "src/index.ts"), "export function hello() { return 2; }\n");
    git(repo, "add", "src/index.ts");
    git(repo, "commit", "-m", "second commit");

    const staleStatus = runSyncCli(repo, ["status", "--json"], env);
    assert.equal(staleStatus.status, 2);
    const staleJson = JSON.parse(staleStatus.stdout);
    assert.equal(staleJson.state, "STALE");
    assert.equal(staleJson.usable, false);
    assert.match(staleJson.reason, /HEAD geaendert/);

    const blockedQuery = runSyncCli(repo, ["query", "god-nodes"], env);
    assert.equal(blockedQuery.status, 2);
    assert.match(blockedQuery.stderr, /STALE/);

    const refresh = runSyncCli(repo, ["sync", "--json"], env);
    assert.equal(refresh.status, 0, refresh.stderr);
    assert.equal(JSON.parse(refresh.stdout).action, "UPDATED");
    assert.equal(runSyncCli(repo, ["status"], env).status, 0);
  });
});

test("lokale relevante Aenderungen triggern STALE/Refresh, ignorierte Dateien jedoch nicht", () => {
  withRepoFixture(({ dir, repo }) => {
    const fake = createFakeGraphifyBinary(dir);
    const env = { GRAPHIFY_BIN: fake.binPath };

    assert.equal(runSyncCli(repo, ["sync"], env).status, 0);

    // Verbotene / ignorierte Dateien duerfen den Graph nicht als STALE markieren.
    writeFileSync(path.join(repo, ".env"), "SECRET=123\n");
    writeFileSync(path.join(repo, "debug.log"), "noise\n");
    mkdirSync(path.join(repo, "apps/web/e2e/live/.auth"), { recursive: true });
    writeFileSync(path.join(repo, "apps/web/e2e/live/.auth/live-user.json"), '{"cookies":[]}\n');

    const stillFresh = runSyncCli(repo, ["status", "--json"], env);
    assert.equal(stillFresh.status, 0);
    assert.equal(JSON.parse(stillFresh.stdout).state, "FRESH");

    // Relevante lokale Aenderung muss sofort STALE ausloesen.
    writeFileSync(path.join(repo, "src/new-feature.ts"), "export const x = 42;\n");
    const dirtyStatus = runSyncCli(repo, ["status", "--json"], env);
    assert.equal(dirtyStatus.status, 2);
    const dirtyJson = JSON.parse(dirtyStatus.stdout);
    assert.equal(dirtyJson.state, "STALE");
    assert.equal(dirtyJson.dirtyFileCount, 1);

    const updated = runSyncCli(repo, ["sync", "--json"], env);
    assert.equal(updated.status, 0);
    assert.equal(JSON.parse(updated.stdout).action, "UPDATED");
    assert.equal(runSyncCli(repo, ["status"], env).status, 0);
  });
});

test("fehlende Installation oder falsche Version meldet im Offline-Modus verstaendlichen Fallback", () => {
  withRepoFixture(({ dir, repo }) => {
    const missingBin = path.join(dir, "does-not-exist-graphify");
    const missingRes = runSyncCli(repo, ["sync", "--offline", "--json"], {
      GRAPHIFY_BIN: missingBin,
    });
    assert.equal(missingRes.status, 1);
    const missingJson = JSON.parse(missingRes.stdout);
    assert.equal(missingJson.ok, false);
    assert.equal(missingJson.action, "UNAVAILABLE");
    assert.match(missingJson.reason, /Fallback/);
    assert.match(missingJson.reason, new RegExp(`${GRAPHIFY_PACKAGE}==${GRAPHIFY_PINNED_VERSION}`));

    const wrongVersion = createFakeGraphifyBinary(dir, { version: "0.8.0" });
    const wrongRes = runSyncCli(repo, ["sync", "--no-install", "--json"], {
      GRAPHIFY_BIN: wrongVersion.binPath,
    });
    assert.equal(wrongRes.status, 1);
    const wrongJson = JSON.parse(wrongRes.stdout);
    assert.equal(wrongJson.action, "UNAVAILABLE");
    assert.equal(wrongJson.installedVersion, "0.8.0");
    assert.match(wrongJson.reason, /weicht vom Pin/);
  });
});

test("fehlerhafter Graph oder beschaedigte/fehlende meta.json wird als CORRUPT erkannt und repariert", () => {
  withRepoFixture(({ dir, repo }) => {
    const fake = createFakeGraphifyBinary(dir);
    const env = { GRAPHIFY_BIN: fake.binPath };

    assert.equal(runSyncCli(repo, ["sync"], env).status, 0);
    const graphPath = path.join(repo, ".graphify-cache/graphify-out/graph.json");
    const metaPath = path.join(repo, ".graphify-cache/meta.json");

    // 1. Defekte graph.json
    writeFileSync(graphPath, "{ broken json", "utf8");
    const corruptStatus = runSyncCli(repo, ["status", "--json"], env);
    assert.equal(corruptStatus.status, 2);
    assert.equal(JSON.parse(corruptStatus.stdout).state, "CORRUPT");

    const blockedQuery = runSyncCli(repo, ["query", "god-nodes"], env);
    assert.equal(blockedQuery.status, 2);
    assert.match(blockedQuery.stderr, /CORRUPT/);

    const repaired = runSyncCli(repo, ["sync", "--json"], env);
    assert.equal(repaired.status, 0);
    assert.equal(JSON.parse(repaired.stdout).state, "FRESH");

    // 2. Defekte meta.json
    writeFileSync(metaPath, "{ invalid meta", "utf8");
    const corruptMeta = runSyncCli(repo, ["status", "--json"], env);
    assert.equal(corruptMeta.status, 2);
    assert.equal(JSON.parse(corruptMeta.stdout).state, "CORRUPT");
    assert.equal(runSyncCli(repo, ["sync"], env).status, 0);

    // 3. Fehlende meta.json bei vorhandenem graph.json
    unlinkSync(metaPath);
    const missingMeta = runSyncCli(repo, ["status", "--json"], env);
    assert.equal(missingMeta.status, 2);
    assert.equal(JSON.parse(missingMeta.stdout).state, "CORRUPT");
    assert.equal(runSyncCli(repo, ["sync"], env).status, 0);

    // 4. Verwaistes Lock mit toter PID blockiert den naechsten Sync nicht.
    const lockDir = path.join(repo, ".graphify-cache/.sync.lock");
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(
      path.join(lockDir, "owner.json"),
      JSON.stringify({
        token: "stale-token",
        pid: 999999,
        startedAt: Date.now() - 60_000,
        host: os.hostname(),
      }),
      "utf8",
    );
    const afterStaleLock = runSyncCli(repo, ["sync", "--json"], env);
    assert.equal(afterStaleLock.status, 0);
    assert.equal(JSON.parse(afterStaleLock.stdout).action, "UNCHANGED");
  });
});

test("status meldet UNAVAILABLE bei falscher CLI, query --auto-sync repariert und --graph-Override wird gesperrt", () => {
  withRepoFixture(({ dir, repo }) => {
    const fake = createFakeGraphifyBinary(dir);
    const wrongVersion = createFakeGraphifyBinary(mkdtempSync(path.join(dir, "wrong-")), {
      version: "0.8.0",
    });

    // query --auto-sync baut fehlenden Cache automatisch auf.
    const autoSynced = runSyncCli(repo, ["query", "--auto-sync", "god-nodes", "--top", "3"], {
      GRAPHIFY_BIN: fake.binPath,
    });
    assert.equal(autoSynced.status, 0, autoSynced.stderr);
    assert.match(autoSynced.stdout, /^OK:god-nodes:/);

    // Cache ist vorhanden, aber falsche CLI-Version -> status muss UNAVAILABLE / usable=false melden.
    const badCliStatus = runSyncCli(repo, ["status", "--json"], {
      GRAPHIFY_BIN: wrongVersion.binPath,
    });
    assert.equal(badCliStatus.status, 2);
    const badCliJson = JSON.parse(badCliStatus.stdout);
    assert.equal(badCliJson.state, "UNAVAILABLE");
    assert.equal(badCliJson.usable, false);

    // --graph und --graph= duerfen bei query nicht ueberschrieben werden.
    const overrideSpace = runSyncCli(repo, ["query", "god-nodes", "--graph", "/tmp/evil.json"], {
      GRAPHIFY_BIN: fake.binPath,
    });
    assert.equal(overrideSpace.status, 2);
    assert.match(overrideSpace.stderr, /--graph/);

    const overrideEquals = runSyncCli(repo, ["query", "god-nodes", "--graph=/tmp/evil.json"], {
      GRAPHIFY_BIN: fake.binPath,
    });
    assert.equal(overrideEquals.status, 2);
    assert.match(overrideEquals.stderr, /--graph/);

    // CLI-Hilfe und fehlender Optionswert liefern klare Exit-Codes.
    const queryHelp = runSyncCli(repo, ["query", "--help"], { GRAPHIFY_BIN: fake.binPath });
    assert.equal(queryHelp.status, 0);
    assert.match(queryHelp.stdout, /Verwendung:/);

    const missingCwd = runSyncCli(repo, ["status", "--cwd"], { GRAPHIFY_BIN: fake.binPath });
    assert.equal(missingCwd.status, 2);
    assert.match(missingCwd.stderr, /--cwd/);
  });
});

test("Post-Build-Audit erkennt auch absolute verbotene Pfade und Symlink-Zielwechsel macht Cache STALE", () => {
  withRepoFixture(({ dir, repo }) => {
    const cleanBin = createFakeGraphifyBinary(dir);
    const env = { GRAPHIFY_BIN: cleanBin.binPath };

    // Symlink anlegen und syncen
    const linkPath = path.join(repo, "src/current-link.ts");
    symlinkSync("index.ts", linkPath);
    assert.equal(runSyncCli(repo, ["sync"], env).status, 0);
    assert.equal(runSyncCli(repo, ["status"], env).status, 0);

    // Symlink-Ziel aendern -> muss STALE ausloesen
    unlinkSync(linkPath);
    symlinkSync("other-target.ts", linkPath);
    const afterRetarget = runSyncCli(repo, ["status", "--json"], env);
    assert.equal(afterRetarget.status, 2);
    assert.equal(JSON.parse(afterRetarget.stdout).state, "STALE");

    // Absoluter verbotener Pfad im Extract wird fail-closed abgewiesen
    const absLeakyBin = createFakeGraphifyBinary(mkdtempSync(path.join(dir, "abs-leaky-")), {
      leakForbiddenPath: path.join(repo, "amplify/data/award-score-write-run.generated.js"),
    });
    const absRejected = runSyncCli(repo, ["sync", "--force", "--json"], {
      GRAPHIFY_BIN: absLeakyBin.binPath,
    });
    assert.equal(absRejected.status, 1);
    const absJson = JSON.parse(absRejected.stdout);
    assert.equal(absJson.action, "REJECTED");
    assert.ok(absJson.forbiddenPaths.includes("amplify/data/award-score-write-run.generated.js"));

    // Rename-/Copy-Paare in parseGitStatusPorcelainZ pruefen
    const parsed = parseGitStatusPorcelainZ(
      "R  src/new.ts\0src/old.ts\0C  src/copy.ts\0src/orig.ts\0",
    );
    assert.deepEqual(parsed, [
      { status: "R ", path: "src/new.ts" },
      { status: "R0", path: "src/old.ts" },
      { status: "C ", path: "src/copy.ts" },
      { status: "R0", path: "src/orig.ts" },
    ]);
  });
});

test("Post-Build-Audit weist verbotene Pfade fail-closed ab und schuetzt bestehenden Cache", () => {
  withRepoFixture(({ dir, repo }) => {
    const cleanBin = createFakeGraphifyBinary(dir);
    assert.equal(runSyncCli(repo, ["sync"], { GRAPHIFY_BIN: cleanBin.binPath }).status, 0);

    const leakyDir = mkdtempSync(path.join(dir, "leaky-"));
    const leakyBin = createFakeGraphifyBinary(leakyDir, {
      leakForbiddenPath: "apps/web/e2e/live/.auth/live-user.json",
    });

    const rejected = runSyncCli(repo, ["sync", "--force", "--json"], {
      GRAPHIFY_BIN: leakyBin.binPath,
    });
    assert.equal(rejected.status, 1);
    const rejectedJson = JSON.parse(rejected.stdout);
    assert.equal(rejectedJson.ok, false);
    assert.equal(rejectedJson.action, "REJECTED");
    assert.ok(rejectedJson.forbiddenPaths.includes("apps/web/e2e/live/.auth/live-user.json"));

    // Bestehender valider Cache wurde nicht ueberschrieben.
    const statusAfterReject = runSyncCli(repo, ["status", "--json"], {
      GRAPHIFY_BIN: cleanBin.binPath,
    });
    assert.equal(statusAfterReject.status, 0);
    assert.equal(JSON.parse(statusAfterReject.stdout).state, "FRESH");
  });
});

test("getrennte Git-Worktrees isolieren ihre Caches vollstaendig voneinander", () => {
  withRepoFixture(({ dir, repo }) => {
    const fake = createFakeGraphifyBinary(dir);
    const env = { GRAPHIFY_BIN: fake.binPath };

    const wt2 = path.join(dir, "worktree-2");
    git(repo, "worktree", "add", "-b", "feature/isolated", wt2);

    const sync1 = runSyncCli(repo, ["sync", "--json"], env);
    const sync2 = runSyncCli(wt2, ["sync", "--json"], env);
    assert.equal(sync1.status, 0, sync1.stderr);
    assert.equal(sync2.status, 0, sync2.stderr);

    const json1 = JSON.parse(sync1.stdout);
    const json2 = JSON.parse(sync2.stdout);
    assert.notEqual(json1.cacheDir, json2.cacheDir);
    assert.notEqual(json1.gitDir, json2.gitDir);

    // Aenderung in Worktree 2 macht nur Worktree 2 STALE; Worktree 1 bleibt FRESH.
    writeFileSync(path.join(wt2, "src/only-in-wt2.ts"), "export const wt2 = true;\n");
    const status1 = runSyncCli(repo, ["status", "--json"], env);
    const status2 = runSyncCli(wt2, ["status", "--json"], env);
    assert.equal(status1.status, 0);
    assert.equal(JSON.parse(status1.stdout).state, "FRESH");
    assert.equal(status2.status, 2);
    assert.equal(JSON.parse(status2.stdout).state, "STALE");
  });
});

test("Ausschlussmuster, Safe-Env und Repository-Governance sind konsistent konfiguriert", () => {
  for (const forbidden of [
    ".env",
    ".env.local",
    "apps/web/.runtime-env.json",
    "apps/web/e2e/live/.auth/live-user.json",
    "apps/web/e2e/test-results/out.json",
    "platform-monitoring.json",
    "amplify_outputs.json",
    "amplify/data/award-score-write-run.generated.js",
    "node_modules/react/index.js",
    "package-lock.json",
    ".graphify-cache/graphify-out/graph.json",
    "dist/index.js",
    "certs/private.pem",
  ]) {
    assert.equal(isForbiddenPath(forbidden), true, `${forbidden} muss ausgeschlossen sein`);
  }

  for (const allowed of [
    "apps/web/src/auth/authService.ts",
    "packages/training-engine/src/index.ts",
    "scripts/graphify-sync.mjs",
    "tests/architecture/graphifySync.test.ts",
  ]) {
    assert.equal(isForbiddenPath(allowed), false, `${allowed} darf nicht ausgeschlossen sein`);
  }

  const sanitized = buildSafeEnv({
    PATH: process.env.PATH,
    OPENAI_API_KEY: "secret-1",
    ANTHROPIC_API_KEY: "secret-2",
    GEMINI_API_KEY: "secret-3",
    KEEP_ME: "ok",
  });
  assert.equal(sanitized.OPENAI_API_KEY, undefined);
  assert.equal(sanitized.ANTHROPIC_API_KEY, undefined);
  assert.equal(sanitized.GEMINI_API_KEY, undefined);
  assert.equal(sanitized.KEEP_ME, "ok");

  // Kein Netzwerk-/Graphify-Seiteneffekt in prepare, build, check oder CI-Workflows.
  const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  assert.equal(pkg.scripts["graphify:sync"], "node scripts/graphify-sync.mjs sync");
  assert.equal(pkg.scripts["graphify:status"], "node scripts/graphify-sync.mjs status");
  assert.equal(pkg.scripts["graphify:query"], "node scripts/graphify-sync.mjs query");
  for (const lifecycleKey of ["prepare", "build", "check", "prebuild", "predev"]) {
    assert.equal(
      String(pkg.scripts[lifecycleKey] ?? "").includes("graphify"),
      false,
      `${lifecycleKey} darf keinen Graphify-Seiteneffekt enthalten`,
    );
  }

  const gitignore = readFileSync(path.join(root, ".gitignore"), "utf8");
  assert.ok(gitignore.includes(".graphify-cache/"));
  assert.ok(gitignore.includes("apps/web/e2e/live/"));

  const graphifyignore = readFileSync(path.join(root, ".graphifyignore"), "utf8");
  for (const entry of [
    ".env",
    "apps/web/.runtime-env.json",
    "apps/web/e2e/live/",
    "package-lock.json",
    ".graphify-cache/",
  ]) {
    assert.ok(graphifyignore.includes(entry), `.graphifyignore muss ${entry} enthalten`);
  }

  const agents = readFileSync(path.join(root, "AGENTS.md"), "utf8");
  assert.ok(agents.includes("npm run graphify:sync"));
  assert.ok(agents.includes("LOCAL_REQUIRED"));
  assert.ok(agents.includes("docs/33-graphify-wissensgraph.md"));
});

test("Dateiänderung waehrend des laufenden Extracts wird korrekt als STALE erkannt", () => {
  withRepoFixture(({ dir, repo }) => {
    const mutatingBin = createFakeGraphifyBinary(dir, {
      mutateFileDuringExtract: {
        path: path.join(repo, "src/index.ts"),
        content: "export function hello() { return 999; }\n",
      },
    });
    const env = { GRAPHIFY_BIN: mutatingBin.binPath };

    const syncRes = runSyncCli(repo, ["sync", "--json"], env);
    assert.equal(syncRes.status, 0, syncRes.stderr);
    const syncJson = JSON.parse(syncRes.stdout);
    assert.equal(syncJson.state, "STALE");

    const statusRes = runSyncCli(repo, ["status", "--json"], env);
    assert.equal(statusRes.status, 2);
    assert.equal(JSON.parse(statusRes.stdout).state, "STALE");
  });
});

test("Symlink-Repo-Root beim Audit, --no-install vor Query und --cwd=/--cache-dir= funktionieren", () => {
  withRepoFixture(({ dir, repo }) => {
    const symlinkRepo = path.join(dir, "repo-symlink");
    symlinkSync(repo, symlinkRepo);

    // Graphify liefert kanonischen Realpath zurueck, Aufrufer arbeitet ueber den Symlink-Pfad.
    const realLeakyBin = createFakeGraphifyBinary(mkdtempSync(path.join(dir, "sym-leaky-")), {
      leakForbiddenPath: path.join(repo, "apps/web/e2e/live/.auth/live-user.json"),
    });
    const rejected = runSyncCli(symlinkRepo, ["sync", "--json"], {
      GRAPHIFY_BIN: realLeakyBin.binPath,
    });
    assert.equal(rejected.status, 1);
    const rejectedJson = JSON.parse(rejected.stdout);
    assert.equal(rejectedJson.action, "REJECTED");
    assert.ok(rejectedJson.forbiddenPaths.includes("apps/web/e2e/live/.auth/live-user.json"));

    // --auto-sync --no-install vor dem Query-Subkommando und --cwd=/--cache-dir=
    const fake = createFakeGraphifyBinary(dir);
    const customCache = path.join(dir, "custom-cache");
    const queryRes = runSyncCli(
      dir,
      [
        "query",
        `--cwd=${repo}`,
        `--cache-dir=${customCache}`,
        "--auto-sync",
        "--no-install",
        "god-nodes",
      ],
      { GRAPHIFY_BIN: fake.binPath },
    );
    assert.equal(queryRes.status, 0, queryRes.stderr);
    assert.ok(queryRes.stdout.includes(customCache));

    // Editor-/OS-Dateien aus .graphifyignore sind ebenfalls ausgeschlossen.
    assert.equal(isForbiddenPath(".vscode/settings.json"), true);
    assert.equal(isForbiddenPath(".idea/workspace.xml"), true);
    assert.equal(isForbiddenPath("src/.DS_Store"), true);
  });
});
