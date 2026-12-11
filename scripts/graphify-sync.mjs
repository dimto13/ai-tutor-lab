#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Idempotentes, lokales Setup- und Refresh-Werkzeug fuer den Graphify-Wissensgraphen.
//
// Sicherheits- und Betriebsvertrag (siehe docs/33-graphify-wissensgraph.md):
// - Gepinntes PyPI-Paket `graphifyy` (CLI `graphify`), niemals aehnlich benannte Pakete.
// - Ausschliesslich lokaler AST-/Code-only-Modus (`--code-only`), keine LLM-Aufrufe,
//   keine API-Keys, keine Uebertragung von Quellcode.
// - Worktree-isolierter Cache unter `<worktree>/.graphify-cache/` (gitignored, nie committet).
// - Stale-Erkennung ueber gepinnte Version, HEAD-SHA, Ignore-Dateien und relevante
//   uncommitted Aenderungen; veraltete oder beschaedigte Graphen gelten niemals als Beleg.
// - Fail-closed Ausschlusspruefung nach jedem Build gegen Secrets, private Evidence,
//   Builds, Lockfiles und Caches (inkl. absoluter Pfade).
// - Advisory-Lock mit atomarem Stale-Rename + Ownership-Token sowie atomarem Cache-Swap.
// - Keine Git-Hook-Installation, kein Seiteneffekt in `npm ci`, `prepare`, Build, CI oder Deploy.

export const GRAPHIFY_PACKAGE = "graphifyy";
export const GRAPHIFY_PINNED_VERSION = "0.9.129";
export const GRAPHIFY_SCHEMA_VERSION = 1;
export const GRAPHIFY_MIN_PYTHON = [3, 11, 5];
export const GRAPHIFY_MAX_PYTHON_EXCLUSIVE = [3, 15, 0];

const DEFAULT_CACHE_DIR_NAME = ".graphify-cache";
const LOCK_DIR_NAME = ".sync.lock";
const LOCK_STALE_MS = 10 * 60 * 1000;
const LOCK_WAIT_TIMEOUT_MS = 120 * 1000;
const LOCK_POLL_MS = 150;

const ALLOWED_QUERY_COMMANDS = new Set([
  "def",
  "callers",
  "callees",
  "chain",
  "importers",
  "tests",
  "outline",
  "affected",
  "query",
  "path",
  "explain",
  "god-nodes",
  "cycles",
]);

const STRIPPED_LLM_ENV_KEYS = [
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_MODEL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_MODEL",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "DEEPSEEK_API_KEY",
  "OPENROUTER_API_KEY",
  "KIMI_API_KEY",
  "MOONSHOT_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "GRAPHIFY_API_KEY",
  "GRAPHIFY_BACKEND",
  "GRAPHIFY_MODEL",
  "NEO4J_PASSWORD",
  "FALKORDB_PASSWORD",
];

// Verbotene Pfade duerfen weder den Fingerprint beeinflussen noch im fertigen Graph erscheinen.
const FORBIDDEN_PATH_PATTERNS = [
  /(^|\/)\.git(\/|$)/i,
  /(^|\/)\.graphify-cache(\/|$)/i,
  /(^|\/)graphify-out(\/|$)/i,
  /(^|\/)node_modules(\/|$)/i,
  /(^|\/)\.npm(\/|$)/i,
  /(^|\/)\.amplify(\/|$)/i,
  /(^|\/)\.amplify-hosting(\/|$)/i,
  /(^|\/)\.wrangler(\/|$)/i,
  /(^|\/)\.output(\/|$)/i,
  /(^|\/)\.vinxi(\/|$)/i,
  /(^|\/)\.tanstack(\/|$)/i,
  /(^|\/)\.nitro(\/|$)/i,
  /(^|\/)dist(\/|$)/i,
  /(^|\/)dist-ssr(\/|$)/i,
  /(^|\/)coverage(\/|$)/i,
  /(^|\/)logs(\/|$)/i,
  /(^|\/)secrets(\/|$)/i,
  /(^|\/)\.auth(\/|$)/i,
  /^apps\/web\/e2e\/live(\/|$)/i,
  /^apps\/web\/e2e\/test-results(\/|$)/i,
  /^apps\/web\/e2e\/playwright-report(\/|$)/i,
  /(^|\/)\.runtime-env\.json$/i,
  /(^|\/)platform-monitoring\.json$/i,
  /(^|\/)amplify_outputs[^/]*$/i,
  /(^|\/)amplifyconfiguration[^/]*$/i,
  /^amplify\/data\/[^/]+\.generated\.js$/i,
  /^apps\/web\/src\/routeTree\.gen\.ts$/i,
  /(^|\/)\.env($|\.)/i,
  /\.env$/i,
  /(^|\/)\.dev\.vars$/i,
  /(^|\/)\.npmrc$/i,
  /(^|\/)\.claude\/settings\.local\.json$/i,
  /(^|\/)package-lock\.json$/i,
  /(^|\/)pnpm-lock\.yaml$/i,
  /(^|\/)yarn\.lock$/i,
  /(^|\/)bun\.lock$/i,
  /\.log$/i,
  /\.local$/i,
  /\.(pem|key|p12|pfx|jks)$/i,
  /(^|\/)\.vscode(\/|$)/i,
  /(^|\/)\.idea(\/|$)/i,
  /(^|\/)\.DS_Store$/i,
  /\.sw[^/]?$/i,
];

function safeRealpath(targetPath) {
  try {
    return realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

export function normalizeRepoPath(rawPath, repoRoot = null) {
  let candidate = String(rawPath ?? "").trim();
  if (!candidate) return "";
  if (repoRoot && path.isAbsolute(candidate)) {
    const resolvedRoot = path.resolve(repoRoot);
    const resolvedCandidate = path.resolve(candidate);
    let rel = path.relative(resolvedRoot, resolvedCandidate);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      const realRoot = safeRealpath(resolvedRoot);
      const realCandidate = safeRealpath(resolvedCandidate);
      rel = path.relative(realRoot, realCandidate);
    }
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      candidate = rel;
    }
  }
  return candidate.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

export function isForbiddenPath(rawPath, repoRoot = null) {
  const normalized = normalizeRepoPath(rawPath, repoRoot);
  if (!normalized) return false;
  return FORBIDDEN_PATH_PATTERNS.some((pattern) => pattern.test(normalized));
}

export function buildSafeEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const key of STRIPPED_LLM_ENV_KEYS) {
    delete env[key];
  }
  const localBin = path.join(os.homedir(), ".local", "bin");
  const currentPath = env.PATH ?? "";
  const pathEntries = currentPath.split(path.delimiter).filter(Boolean);
  if (!pathEntries.includes(localBin)) {
    env.PATH = [localBin, ...pathEntries].join(path.delimiter);
  }
  return env;
}

export function parseGraphifyVersion(output) {
  const match = String(output ?? "").match(/\b(\d+\.\d+\.\d+(?:[a-zA-Z0-9.-]*)?)\b/);
  return match ? match[1] : null;
}

export function compareSemverTuple(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) return av - bv;
  }
  return 0;
}

export function parsePythonVersion(output) {
  const match = String(output ?? "").match(/Python\s+(\d+)\.(\d+)\.(\d+)/i);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function isSupportedPythonVersion(tuple) {
  if (!tuple) return false;
  return (
    compareSemverTuple(tuple, GRAPHIFY_MIN_PYTHON) >= 0 &&
    compareSemverTuple(tuple, GRAPHIFY_MAX_PYTHON_EXCLUSIVE) < 0
  );
}

function formatCommandError(res) {
  return (
    res.error?.message ||
    res.stderr.trim() ||
    res.stdout.trim() ||
    `Exit-Code ${String(res.status)}`
  );
}

function extractStats(validation) {
  return {
    nodeCount: validation.nodeCount,
    edgeCount: validation.edgeCount,
    communityCount: validation.communityCount,
    fileCount: validation.fileCount,
    graphBytes: validation.graphBytes,
  };
}

function runCommand(command, args, { cwd, env } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env: env ?? buildSafeEnv(),
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error ?? null,
  };
}

function git(cwd, args, env) {
  return runCommand("git", args, { cwd, env });
}

export function resolveWorktreeContext(startDir = process.cwd(), env = buildSafeEnv()) {
  const top = git(startDir, ["rev-parse", "--show-toplevel"], env);
  if (top.error || top.status !== 0 || !top.stdout.trim()) {
    throw new Error(`Kein Git-Arbeitsbaum unter ${startDir}: ${formatCommandError(top)}`);
  }
  const repoRoot = path.resolve(top.stdout.trim());
  const gitDirRes = git(repoRoot, ["rev-parse", "--absolute-git-dir"], env);
  const gitDir =
    gitDirRes.status === 0 && gitDirRes.stdout.trim()
      ? path.resolve(gitDirRes.stdout.trim())
      : path.join(repoRoot, ".git");
  const commonDirRes = git(repoRoot, ["rev-parse", "--git-common-dir"], env);
  const gitCommonDir =
    commonDirRes.status === 0 && commonDirRes.stdout.trim()
      ? path.resolve(repoRoot, commonDirRes.stdout.trim())
      : gitDir;
  const headRes = git(repoRoot, ["rev-parse", "HEAD"], env);
  const headSha = headRes.status === 0 && headRes.stdout.trim() ? headRes.stdout.trim() : "NO_HEAD";
  const branchRes = git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"], env);
  const branch =
    branchRes.status === 0 && branchRes.stdout.trim() ? branchRes.stdout.trim() : "DETACHED";

  return {
    repoRoot,
    gitDir,
    gitCommonDir,
    isLinkedWorktree: gitDir !== gitCommonDir,
    headSha,
    branch,
  };
}

function hashFileContent(filePath) {
  try {
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink()) {
      const target = readlinkSync(filePath);
      return `SYMLINK:${createHash("sha256").update(target).digest("hex")}`;
    }
    if (stat.isDirectory()) {
      return "DIR";
    }
    const content = readFileSync(filePath);
    return createHash("sha256").update(content).digest("hex");
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return "DELETED";
    }
    return `ERR:${String(error)}`;
  }
}

export function parseGitStatusPorcelainZ(stdout) {
  if (!stdout) return [];
  const tokens = stdout.split("\0");
  const entries = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) continue;
    const status = token.slice(0, 2);
    const filePath = token.slice(3);
    if (!filePath) continue;
    entries.push({ status, path: normalizeRepoPath(filePath) });
    // Rename/Copy records emit a second NUL-terminated path for the original filename.
    if (status[0] === "R" || status[0] === "C" || status[1] === "R" || status[1] === "C") {
      const origPath = tokens[i + 1];
      if (origPath) {
        entries.push({ status: "R0", path: normalizeRepoPath(origPath) });
        i += 1;
      }
    }
  }
  return entries;
}

export function computeRepoFingerprint(context, env = buildSafeEnv()) {
  const hash = createHash("sha256");
  hash.update(`schema:${GRAPHIFY_SCHEMA_VERSION}\n`);
  hash.update(`package:${GRAPHIFY_PACKAGE}@${GRAPHIFY_PINNED_VERSION}\n`);
  hash.update(`head:${context.headSha}\n`);

  for (const ignoreFile of [".graphifyignore", ".gitignore"]) {
    const full = path.join(context.repoRoot, ignoreFile);
    hash.update(`ignore:${ignoreFile}:${hashFileContent(full)}\n`);
  }

  const statusRes = git(
    context.repoRoot,
    ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
    env,
  );
  if (statusRes.status !== 0) {
    throw new Error(`git status fehlgeschlagen: ${formatCommandError(statusRes)}`);
  }

  const rawEntries = parseGitStatusPorcelainZ(statusRes.stdout);
  const relevantDirty = [];
  for (const entry of rawEntries) {
    if (isForbiddenPath(entry.path, context.repoRoot)) continue;
    relevantDirty.push(entry);
  }
  relevantDirty.sort((a, b) =>
    a.path === b.path ? a.status.localeCompare(b.status) : a.path.localeCompare(b.path),
  );

  for (const entry of relevantDirty) {
    const full = path.join(context.repoRoot, entry.path);
    const contentHash = entry.status.includes("D") ? "DELETED" : hashFileContent(full);
    hash.update(`dirty:${entry.status}:${entry.path}:${contentHash}\n`);
  }

  return {
    stateFingerprint: hash.digest("hex"),
    dirtyFiles: relevantDirty.map((entry) => entry.path),
  };
}

export function resolveCacheDir(repoRoot, explicitCacheDir = null, env = process.env) {
  const candidate = explicitCacheDir || env.GRAPHIFY_CACHE_DIR;
  if (candidate) {
    return path.resolve(repoRoot, candidate);
  }
  return path.join(repoRoot, DEFAULT_CACHE_DIR_NAME);
}

export function resolveGraphifyBinary(env = buildSafeEnv()) {
  if (env.GRAPHIFY_BIN) {
    return env.GRAPHIFY_BIN;
  }
  const localCandidate = path.join(os.homedir(), ".local", "bin", "graphify");
  if (existsSync(localCandidate)) {
    return localCandidate;
  }
  const whichRes = runCommand("which", ["graphify"], { env });
  if (whichRes.status === 0 && whichRes.stdout.trim()) {
    return whichRes.stdout.trim().split(/\r?\n/)[0];
  }
  return null;
}

export function inspectGraphifyInstallation(env = buildSafeEnv()) {
  const binary = resolveGraphifyBinary(env);
  if (!binary) {
    return {
      installed: false,
      binary: null,
      version: null,
      matchesPin: false,
      error: "graphify CLI nicht gefunden",
    };
  }
  const versionRes = runCommand(binary, ["--version"], { env });
  if (versionRes.error || versionRes.status !== 0) {
    return {
      installed: false,
      binary,
      version: null,
      matchesPin: false,
      error: formatCommandError(versionRes),
    };
  }
  const version = parseGraphifyVersion(`${versionRes.stdout}\n${versionRes.stderr}`);
  return {
    installed: Boolean(version),
    binary,
    version,
    matchesPin: version === GRAPHIFY_PINNED_VERSION,
    error: version ? null : "Version konnte aus `graphify --version` nicht gelesen werden",
  };
}

function detectInstaller(env = buildSafeEnv()) {
  const uvWhich = runCommand("which", ["uv"], { env });
  if (uvWhich.status === 0 && uvWhich.stdout.trim()) {
    return { tool: "uv", binary: uvWhich.stdout.trim().split(/\r?\n/)[0] };
  }
  const pipxWhich = runCommand("which", ["pipx"], { env });
  if (pipxWhich.status === 0 && pipxWhich.stdout.trim()) {
    return { tool: "pipx", binary: pipxWhich.stdout.trim().split(/\r?\n/)[0] };
  }
  return null;
}

function detectPythonForInstall(env = buildSafeEnv()) {
  for (const candidate of ["python3.14", "python3.13", "python3.12", "python3.11", "python3"]) {
    const res = runCommand(candidate, ["--version"], { env });
    if (res.status === 0) {
      const parsed = parsePythonVersion(`${res.stdout}\n${res.stderr}`);
      if (isSupportedPythonVersion(parsed)) {
        return { binary: candidate, version: parsed.join(".") };
      }
    }
  }
  return null;
}

export function ensurePinnedGraphify({ offline = false, noInstall = false, env = buildSafeEnv() }) {
  const initial = inspectGraphifyInstallation(env);
  if (initial.installed && initial.matchesPin) {
    return { ...initial, installedNow: false, installer: null };
  }

  const expectedSpec = `${GRAPHIFY_PACKAGE}==${GRAPHIFY_PINNED_VERSION}`;
  const installHint = `uv tool install --force "${expectedSpec}"`;

  if (offline || noInstall) {
    const reason = initial.installed
      ? `Installierte Version ${initial.version} weicht vom Pin ${GRAPHIFY_PINNED_VERSION} ab.`
      : `graphify CLI nicht installiert (${initial.error}).`;
    return {
      ...initial,
      installedNow: false,
      installer: null,
      fallbackReason: `${reason} Automatische Installation im Offline-/No-Install-Modus deaktiviert. Nachholen mit: ${installHint}. Fallback: reguläre Codeanalyse per rg/Dateilesung verwenden.`,
    };
  }

  const installer = detectInstaller(env);
  if (!installer) {
    return {
      ...initial,
      installedNow: false,
      installer: null,
      fallbackReason: `Weder uv noch pipx gefunden. Bitte uv installieren und danach \`${installHint}\` ausfuehren. Fallback: reguläre Codeanalyse per rg/Dateilesung verwenden.`,
    };
  }

  const python = detectPythonForInstall(env);
  const args =
    installer.tool === "uv"
      ? [
          "tool",
          "install",
          "--force",
          ...(python ? ["--python", python.version] : []),
          expectedSpec,
        ]
      : ["install", "--force", ...(python ? ["--python", python.binary] : []), expectedSpec];

  const installLockDir = path.join(os.tmpdir(), `ai-tutor-lab-${GRAPHIFY_PACKAGE}-install`);
  const releaseInstallLock = acquireLock(installLockDir);
  try {
    // Nach Erwerb des benutzerweiten Install-Locks erneut pruefen (falls ein paralleles Worktree
    // die Installation soeben abgeschlossen hat).
    const afterWait = inspectGraphifyInstallation(buildSafeEnv(env));
    if (afterWait.installed && afterWait.matchesPin) {
      return { ...afterWait, installedNow: false, installer: null };
    }

    const installRes = runCommand(installer.binary, args, { env });
    if (installRes.error || installRes.status !== 0) {
      return {
        ...initial,
        installedNow: false,
        installer: installer.tool,
        fallbackReason: `Installation von ${expectedSpec} ueber ${installer.tool} fehlgeschlagen (${formatCommandError(installRes)}). Fallback: reguläre Codeanalyse per rg/Dateilesung verwenden.`,
      };
    }

    const refreshedEnv = buildSafeEnv(env);
    const verified = inspectGraphifyInstallation(refreshedEnv);
    if (!verified.installed || !verified.matchesPin) {
      return {
        ...verified,
        installedNow: false,
        installer: installer.tool,
        fallbackReason: `Nach ${installer.tool}-Installation wurde erwartet ${GRAPHIFY_PINNED_VERSION}, gefunden ${verified.version ?? "keine"} (${verified.error ?? "PATH pruefen"}). Fallback: reguläre Codeanalyse per rg/Dateilesung verwenden.`,
      };
    }

    return { ...verified, installedNow: true, installer: installer.tool };
  } finally {
    releaseInstallLock();
  }
}

export function validateGraphArtifacts(graphOutDir, repoRoot = null) {
  const graphPath = path.join(graphOutDir, "graph.json");
  if (!existsSync(graphPath)) {
    return { ok: false, reason: "graph.json fehlt", graphPath };
  }

  let parsed;
  let graphBytes = 0;
  try {
    graphBytes = statSync(graphPath).size;
    parsed = JSON.parse(readFileSync(graphPath, "utf8"));
  } catch (error) {
    return {
      ok: false,
      reason: `graph.json ist nicht lesbar oder ungueltiges JSON: ${error instanceof Error ? error.message : String(error)}`,
      graphPath,
    };
  }

  if (!parsed || typeof parsed !== "object") {
    return { ok: false, reason: "graph.json enthaelt kein JSON-Objekt", graphPath };
  }
  const nodes = Array.isArray(parsed.nodes) ? parsed.nodes : null;
  const links = Array.isArray(parsed.links)
    ? parsed.links
    : Array.isArray(parsed.edges)
      ? parsed.edges
      : null;

  if (!nodes || !links) {
    return {
      ok: false,
      reason: "graph.json fehlen gueltige Arrays `nodes` und `links`/`edges`",
      graphPath,
    };
  }

  const forbiddenHits = new Set();
  const communities = new Set();
  const sourceFiles = new Set();
  for (const node of nodes) {
    if (!node || typeof node !== "object") continue;
    if (node.community !== undefined && node.community !== null) {
      communities.add(String(node.community));
    }
    if (typeof node.source_file === "string" && node.source_file.trim()) {
      const normalized = normalizeRepoPath(node.source_file, repoRoot);
      sourceFiles.add(normalized);
      if (isForbiddenPath(normalized, repoRoot)) {
        forbiddenHits.add(normalized);
      }
    }
  }

  const manifestPath = path.join(graphOutDir, "manifest.json");
  let manifestFileCount = null;
  if (existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      if (manifest && typeof manifest === "object" && !Array.isArray(manifest)) {
        const keys = Object.keys(manifest);
        manifestFileCount = keys.length;
        for (const key of keys) {
          const normalized = normalizeRepoPath(key, repoRoot);
          if (isForbiddenPath(normalized, repoRoot)) {
            forbiddenHits.add(normalized);
          }
        }
      }
    } catch (error) {
      return {
        ok: false,
        reason: `manifest.json ist beschaedigt: ${error instanceof Error ? error.message : String(error)}`,
        graphPath,
      };
    }
  }

  if (forbiddenHits.size > 0) {
    return {
      ok: false,
      reason: `Ausschlussverletzung: verbotene Pfade im Graph gefunden (${[...forbiddenHits].slice(0, 10).join(", ")})`,
      graphPath,
      forbiddenPaths: [...forbiddenHits],
    };
  }

  return {
    ok: true,
    graphPath,
    graphBytes,
    nodeCount: nodes.length,
    edgeCount: links.length,
    communityCount: communities.size,
    fileCount: manifestFileCount ?? sourceFiles.size,
  };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "EPERM") {
      return true;
    }
    return false;
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function acquireLock(cacheDir, { timeoutMs = LOCK_WAIT_TIMEOUT_MS } = {}) {
  mkdirSync(cacheDir, { recursive: true });
  const lockDir = path.join(cacheDir, LOCK_DIR_NAME);
  const ownerFile = path.join(lockDir, "owner.json");
  const lockToken = randomUUID();
  const deadline = Date.now() + timeoutMs;

  while (true) {
    try {
      mkdirSync(lockDir);
      writeFileSync(
        ownerFile,
        JSON.stringify({
          token: lockToken,
          pid: process.pid,
          startedAt: Date.now(),
          host: os.hostname(),
        }),
        "utf8",
      );
      return () => {
        // Nur freigeben, wenn owner.json noch unserem eigenen Token entspricht.
        try {
          const currentOwner = JSON.parse(readFileSync(ownerFile, "utf8"));
          if (currentOwner?.token !== lockToken) {
            return;
          }
        } catch {
          return;
        }
        const releaseTmp = path.join(cacheDir, `.release-lock-${process.pid}-${Date.now()}`);
        try {
          renameSync(lockDir, releaseTmp);
          rmSync(releaseTmp, { recursive: true, force: true });
        } catch {
          // Lock wurde zwischenzeitlich bereits entfernt oder uebernommen.
        }
      };
    } catch (error) {
      if (!error || typeof error !== "object" || !("code" in error) || error.code !== "EEXIST") {
        throw error;
      }

      // Pruefen, ob der Lock verwaist ist (tote PID oder abgelaufene TTL).
      let stale = false;
      try {
        const owner = JSON.parse(readFileSync(ownerFile, "utf8"));
        const ageMs = Date.now() - Number(owner.startedAt ?? 0);
        if (owner.host === os.hostname() && !isPidAlive(Number(owner.pid))) {
          stale = true;
        } else if (ageMs > LOCK_STALE_MS) {
          stale = true;
        }
      } catch {
        // Lock-Verzeichnis existiert moeglicherweise gerade ohne owner.json (Race beim Anlegen);
        // erst nach einem kurzen Intervall als verwaist betrachten.
        try {
          const mtimeMs = statSync(lockDir).mtimeMs;
          if (Date.now() - mtimeMs > 5000) {
            stale = true;
          }
        } catch {
          // Lock wurde soeben freigegeben.
          continue;
        }
      }

      if (stale) {
        // Atomares Wegschieben: nur der Prozess, dessen renameSync gewinnt, loescht das verwaiste Lock.
        const staleTmp = path.join(cacheDir, `.stale-lock-${process.pid}-${Date.now()}`);
        try {
          renameSync(lockDir, staleTmp);
          rmSync(staleTmp, { recursive: true, force: true });
        } catch {
          // Ein paralleler Prozess hat das verwaiste Lock bereits weggeschoben oder uebernommen.
        }
        continue;
      }

      if (Date.now() >= deadline) {
        throw new Error(
          `Timeout beim Warten auf Graphify-Lock (${lockDir}). Falls kein anderer Prozess laeuft, Lock manuell entfernen.`,
        );
      }
      sleepSync(LOCK_POLL_MS);
    }
  }
}

export function evaluateGraphStatus({
  cwd = process.cwd(),
  cacheDir: explicitCacheDir = null,
  env = buildSafeEnv(),
} = {}) {
  const context = resolveWorktreeContext(cwd, env);
  const cacheDir = resolveCacheDir(context.repoRoot, explicitCacheDir, env);
  const graphOutDir = path.join(cacheDir, "graphify-out");
  const graphPath = path.join(graphOutDir, "graph.json");
  const metaPath = path.join(cacheDir, "meta.json");
  const tool = inspectGraphifyInstallation(env);
  const { stateFingerprint, dirtyFiles } = computeRepoFingerprint(context, env);

  const base = {
    package: GRAPHIFY_PACKAGE,
    pinnedVersion: GRAPHIFY_PINNED_VERSION,
    installedVersion: tool.version,
    toolMatchesPin: tool.matchesPin,
    binary: tool.binary,
    repoRoot: context.repoRoot,
    gitDir: context.gitDir,
    isLinkedWorktree: context.isLinkedWorktree,
    branch: context.branch,
    headSha: context.headSha,
    dirtyFileCount: dirtyFiles.length,
    stateFingerprint,
    cacheDir,
    graphPath,
    metaPath,
  };

  if (!existsSync(graphPath) && !existsSync(metaPath)) {
    return {
      ...base,
      state: "MISSING",
      usable: false,
      reason: "Noch kein lokaler Graphify-Cache fuer dieses Worktree vorhanden.",
      meta: null,
    };
  }

  let meta = null;
  if (existsSync(metaPath)) {
    try {
      meta = JSON.parse(readFileSync(metaPath, "utf8"));
    } catch (error) {
      return {
        ...base,
        state: "CORRUPT",
        usable: false,
        reason: `meta.json ist beschaedigt: ${error instanceof Error ? error.message : String(error)}`,
        meta: null,
      };
    }
  } else {
    return {
      ...base,
      state: "CORRUPT",
      usable: false,
      reason: "meta.json fehlt fuer den vorhandenen Graph-Cache.",
      meta: null,
    };
  }

  const validation = validateGraphArtifacts(graphOutDir, context.repoRoot);
  if (!validation.ok) {
    return {
      ...base,
      state: "CORRUPT",
      usable: false,
      reason: validation.reason,
      meta,
    };
  }

  const stats = extractStats(validation);
  const staleReasons = [];
  if (meta.schemaVersion !== GRAPHIFY_SCHEMA_VERSION) {
    staleReasons.push(`Schema-Version ${meta.schemaVersion} != ${GRAPHIFY_SCHEMA_VERSION}`);
  }
  if (meta.pinnedVersion !== GRAPHIFY_PINNED_VERSION) {
    staleReasons.push(`Graph-Version ${meta.pinnedVersion} != ${GRAPHIFY_PINNED_VERSION}`);
  }
  if (meta.repoRoot !== context.repoRoot || meta.gitDir !== context.gitDir) {
    staleReasons.push("Cache stammt aus einem anderen Worktree");
  }
  if (meta.headSha !== context.headSha) {
    staleReasons.push(
      `HEAD geaendert (${String(meta.headSha).slice(0, 8)} -> ${context.headSha.slice(0, 8)})`,
    );
  }
  if (meta.stateFingerprint !== stateFingerprint) {
    staleReasons.push("Lokaler Dateistand oder Ignore-Regeln haben sich geaendert");
  }

  if (staleReasons.length > 0) {
    return {
      ...base,
      state: "STALE",
      usable: false,
      reason: staleReasons.join("; "),
      meta,
      stats,
    };
  }

  if (!tool.installed || !tool.matchesPin) {
    return {
      ...base,
      state: "UNAVAILABLE",
      usable: false,
      reason: `Cache ist inhaltlich aktuell, aber gepinnte CLI ${GRAPHIFY_PACKAGE}==${GRAPHIFY_PINNED_VERSION} ist nicht verfuegbar (gefunden: ${tool.version ?? "keine"}).`,
      meta,
      stats,
    };
  }

  return {
    ...base,
    state: "FRESH",
    usable: true,
    reason: "Graph ist aktuell, validiert und auf dieses Worktree isoliert.",
    meta,
    stats,
  };
}

export function syncGraph({
  cwd = process.cwd(),
  cacheDir: explicitCacheDir = null,
  force = false,
  offline = false,
  noInstall = false,
  env = buildSafeEnv(),
} = {}) {
  const context = resolveWorktreeContext(cwd, env);
  const cacheDir = resolveCacheDir(context.repoRoot, explicitCacheDir, env);
  const releaseLock = acquireLock(cacheDir);

  try {
    const tool = ensurePinnedGraphify({
      offline: offline || env.GRAPHIFY_OFFLINE === "1",
      noInstall,
      env,
    });
    if (!tool.installed || !tool.matchesPin) {
      return {
        ok: false,
        action: "UNAVAILABLE",
        state: "UNAVAILABLE",
        reason: tool.fallbackReason || tool.error || "graphify nicht verfuegbar",
        repoRoot: context.repoRoot,
        cacheDir,
        pinnedVersion: GRAPHIFY_PINNED_VERSION,
        installedVersion: tool.version,
      };
    }

    const activeEnv = buildSafeEnv(env);
    const beforeStatus = evaluateGraphStatus({ cwd: context.repoRoot, cacheDir, env: activeEnv });
    if (!force && beforeStatus.state === "FRESH") {
      return {
        ok: true,
        action: "UNCHANGED",
        state: "FRESH",
        reason: "Graph bereits aktuell (idempotenter No-Op).",
        repoRoot: context.repoRoot,
        gitDir: context.gitDir,
        cacheDir,
        graphPath: beforeStatus.graphPath,
        headSha: beforeStatus.headSha,
        dirtyFileCount: beforeStatus.dirtyFileCount,
        pinnedVersion: GRAPHIFY_PINNED_VERSION,
        installedVersion: tool.version,
        installedNow: tool.installedNow,
        stats: beforeStatus.stats,
        meta: beforeStatus.meta,
      };
    }

    const stagingRoot = path.join(cacheDir, `.staging-${process.pid}-${Date.now()}`);
    const stagingGraphOut = path.join(stagingRoot, "graphify-out");
    const targetGraphOut = path.join(cacheDir, "graphify-out");
    const backupGraphOut = path.join(cacheDir, `.backup-${process.pid}-${Date.now()}`);
    const metaPath = path.join(cacheDir, "meta.json");
    const tempMetaPath = path.join(cacheDir, `.meta-${process.pid}-${Date.now()}.json`);

    mkdirSync(stagingRoot, { recursive: true });
    // Pre-Extract-Stand (HEAD + Fingerprint) vor dem Extract erfassen und genau diesen in
    // meta.json speichern: Aendert sich waehrend des Builds eine Datei oder HEAD, erkennt
    // der naechste status-/query-Aufruf den Drift korrekt als STALE statt faelschlich FRESH.
    const preExtractContext = resolveWorktreeContext(context.repoRoot, activeEnv);
    const preExtractFingerprint = computeRepoFingerprint(preExtractContext, activeEnv);
    const startedMs = Date.now();
    try {
      const extractRes = runCommand(
        tool.binary,
        ["extract", context.repoRoot, "--code-only", "--out", stagingRoot, "--force"],
        { cwd: context.repoRoot, env: activeEnv },
      );
      const durationMs = Date.now() - startedMs;

      if (extractRes.error || extractRes.status !== 0) {
        return {
          ok: false,
          action: "FAILED",
          state: beforeStatus.state,
          reason: `graphify extract --code-only fehlgeschlagen: ${formatCommandError(extractRes)}`,
          repoRoot: context.repoRoot,
          cacheDir,
          durationMs,
        };
      }

      const validation = validateGraphArtifacts(stagingGraphOut, context.repoRoot);
      if (!validation.ok) {
        return {
          ok: false,
          action: "REJECTED",
          state: beforeStatus.state,
          reason: `Generierter Graph abgewiesen (fail-closed): ${validation.reason}`,
          forbiddenPaths: validation.forbiddenPaths ?? [],
          repoRoot: context.repoRoot,
          cacheDir,
          durationMs,
        };
      }

      const stats = extractStats(validation);

      // Atomarer Swap: bestehendes graphify-out kurzzeitig verschieben, neues einsetzen, altes loeschen.
      let movedBackup = false;
      try {
        if (existsSync(targetGraphOut)) {
          renameSync(targetGraphOut, backupGraphOut);
          movedBackup = true;
        }
        renameSync(stagingGraphOut, targetGraphOut);
        if (movedBackup) {
          rmSync(backupGraphOut, { recursive: true, force: true });
        }
      } catch (swapError) {
        if (movedBackup && !existsSync(targetGraphOut) && existsSync(backupGraphOut)) {
          renameSync(backupGraphOut, targetGraphOut);
        }
        throw swapError;
      }

      const meta = {
        schemaVersion: GRAPHIFY_SCHEMA_VERSION,
        package: GRAPHIFY_PACKAGE,
        pinnedVersion: GRAPHIFY_PINNED_VERSION,
        installedVersion: tool.version,
        mode: "code-only",
        repoRoot: preExtractContext.repoRoot,
        gitDir: preExtractContext.gitDir,
        isLinkedWorktree: preExtractContext.isLinkedWorktree,
        branch: preExtractContext.branch,
        headSha: preExtractContext.headSha,
        dirtyFileCount: preExtractFingerprint.dirtyFiles.length,
        stateFingerprint: preExtractFingerprint.stateFingerprint,
        builtAt: new Date().toISOString(),
        durationMs,
        ...stats,
        graphPath: path.join(targetGraphOut, "graph.json"),
      };

      writeFileSync(tempMetaPath, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
      renameSync(tempMetaPath, metaPath);

      const postStatus = evaluateGraphStatus({ cwd: context.repoRoot, cacheDir, env: activeEnv });

      return {
        ok: true,
        action: beforeStatus.state === "MISSING" ? "CREATED" : "UPDATED",
        state: postStatus.state,
        reason:
          postStatus.state === "FRESH"
            ? `Graph erfolgreich ${beforeStatus.state === "MISSING" ? "erzeugt" : "aktualisiert"} (code-only, ohne LLM).`
            : `Graph erzeugt, aber Arbeitsbaum hat sich waehrend des Builds geaendert (${postStatus.state}: ${postStatus.reason}).`,
        repoRoot: meta.repoRoot,
        gitDir: meta.gitDir,
        cacheDir,
        graphPath: meta.graphPath,
        headSha: meta.headSha,
        dirtyFileCount: meta.dirtyFileCount,
        pinnedVersion: GRAPHIFY_PINNED_VERSION,
        installedVersion: tool.version,
        installedNow: tool.installedNow,
        durationMs,
        stats,
        meta,
      };
    } finally {
      rmSync(stagingRoot, { recursive: true, force: true });
      rmSync(tempMetaPath, { force: true });
      rmSync(backupGraphOut, { recursive: true, force: true });
    }
  } finally {
    releaseLock();
  }
}

export function queryGraph({
  cwd = process.cwd(),
  cacheDir: explicitCacheDir = null,
  autoSync = false,
  offline = false,
  noInstall = false,
  queryArgs = [],
  env = buildSafeEnv(),
} = {}) {
  if (queryArgs.length === 0) {
    return {
      ok: false,
      exitCode: 2,
      stdout: "",
      stderr: `Fehlendes Query-Subkommando. Erlaubt: ${[...ALLOWED_QUERY_COMMANDS].join(", ")}`,
    };
  }
  const subcommand = queryArgs[0];
  if (!ALLOWED_QUERY_COMMANDS.has(subcommand)) {
    return {
      ok: false,
      exitCode: 2,
      stdout: "",
      stderr: `Unzulaessiges Query-Subkommando "${subcommand}". Erlaubt: ${[...ALLOWED_QUERY_COMMANDS].join(", ")}`,
    };
  }

  const hasGraphOverride = queryArgs.some((arg) => arg === "--graph" || arg.startsWith("--graph="));
  if (hasGraphOverride) {
    return {
      ok: false,
      exitCode: 2,
      stdout: "",
      stderr:
        "Das Argument `--graph` darf bei `graphify:query` nicht ueberschrieben werden; es wird immer der validierte Worktree-Cache genutzt.",
    };
  }

  let status = evaluateGraphStatus({ cwd, cacheDir: explicitCacheDir, env });
  if (status.state !== "FRESH" && autoSync) {
    const syncResult = syncGraph({ cwd, cacheDir: explicitCacheDir, offline, noInstall, env });
    if (!syncResult.ok) {
      return {
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr: `Auto-Sync fehlgeschlagen (${syncResult.action}): ${syncResult.reason}`,
      };
    }
    status = evaluateGraphStatus({ cwd, cacheDir: explicitCacheDir, env });
  }

  if (status.state !== "FRESH") {
    return {
      ok: false,
      exitCode: 2,
      stdout: "",
      stderr: `Graphify-Cache ist ${status.state} (${status.reason}). Ein veralteter, fehlender oder nicht ausfuehrbarer Graph darf nicht als aktueller Beleg verwendet werden. Bitte zuerst \`npm run graphify:sync\` ausfuehren (oder \`--auto-sync\` nutzen).`,
    };
  }

  const forwardedArgs = [...queryArgs, "--graph", status.graphPath];
  const res = runCommand(status.binary, forwardedArgs, { cwd: status.repoRoot, env });
  return {
    ok: res.status === 0,
    exitCode: res.status ?? 1,
    stdout: res.stdout,
    stderr: res.stderr || res.error?.message || "",
    graphPath: status.graphPath,
  };
}

function consumeOptionValue(argv, index, optionName) {
  const next = argv[index + 1];
  if (next === undefined || next === "" || next.startsWith("-")) {
    throw new Error(`Option ${optionName} erwartet einen nicht-leeren Wert.`);
  }
  return next;
}

export function parseCliArgs(argv) {
  const flags = {
    json: false,
    force: false,
    offline: false,
    noInstall: false,
    autoSync: false,
    cacheDir: null,
    cwd: process.cwd(),
  };
  const positional = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const inQuerySubcommand = positional[0] === "query" && positional.length >= 2;
    if (inQuerySubcommand) {
      positional.push(arg);
      continue;
    }

    if (arg === "-h" || arg === "--help") {
      return { command: "help", rest: [], flags };
    }
    if (arg === "--json" && positional[0] !== "query") {
      flags.json = true;
    } else if (arg === "--force" && positional[0] !== "query") {
      flags.force = true;
    } else if (arg === "--offline") {
      flags.offline = true;
    } else if (arg === "--no-install") {
      flags.noInstall = true;
    } else if (arg === "--auto-sync") {
      flags.autoSync = true;
    } else if (arg === "--cache-dir") {
      flags.cacheDir = consumeOptionValue(argv, i, "--cache-dir");
      i += 1;
    } else if (arg.startsWith("--cache-dir=")) {
      const value = arg.slice("--cache-dir=".length);
      if (!value) throw new Error("Option --cache-dir erwartet einen nicht-leeren Wert.");
      flags.cacheDir = value;
    } else if (arg === "--cwd") {
      flags.cwd = consumeOptionValue(argv, i, "--cwd");
      i += 1;
    } else if (arg.startsWith("--cwd=")) {
      const value = arg.slice("--cwd=".length);
      if (!value) throw new Error("Option --cwd erwartet einen nicht-leeren Wert.");
      flags.cwd = value;
    } else {
      positional.push(arg);
    }
  }

  return { command: positional[0] ?? "sync", rest: positional.slice(1), flags };
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function printUsage() {
  process.stdout.write(
    [
      `Graphify lokales Setup- & Refresh-Werkzeug (${GRAPHIFY_PACKAGE}==${GRAPHIFY_PINNED_VERSION}, code-only)`,
      "",
      "Verwendung:",
      "  npm run graphify:sync   [-- --force --offline --no-install --json]",
      "  npm run graphify:status [-- --json]",
      "  npm run graphify:query  -- [--auto-sync] <def|callers|callees|chain|importers|tests|outline|affected|query|path|explain|god-nodes|cycles> ...",
      "",
    ].join("\n"),
  );
}

function main() {
  let parsed;
  try {
    parsed = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    printUsage();
    process.exit(2);
  }
  const { command, rest, flags } = parsed;
  if (command === "help") {
    printUsage();
    process.exit(0);
  }

  if (command === "status") {
    const status = evaluateGraphStatus({ cwd: flags.cwd, cacheDir: flags.cacheDir });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
    } else {
      process.stdout.write(
        [
          `Graphify-Status: ${status.state}`,
          `  Paket/Pin:     ${status.package}==${status.pinnedVersion} (installiert: ${status.installedVersion ?? "nicht gefunden"})`,
          `  Worktree:      ${status.repoRoot}${status.isLinkedWorktree ? " (linked worktree)" : ""}`,
          `  Branch/HEAD:   ${status.branch} @ ${status.headSha.slice(0, 12)} (dirty: ${status.dirtyFileCount})`,
          `  Cache:         ${status.cacheDir}`,
          ...(status.stats
            ? [
                `  Graph:         ${status.stats.nodeCount} Knoten, ${status.stats.edgeCount} Kanten, ${status.stats.communityCount} Communities, ${status.stats.fileCount} Dateien (${formatBytes(status.stats.graphBytes)})`,
              ]
            : []),
          `  Hinweis:       ${status.reason}`,
          "",
        ].join("\n"),
      );
    }
    process.exit(status.state === "FRESH" ? 0 : 2);
  }

  if (command === "sync") {
    const result = syncGraph({
      cwd: flags.cwd,
      cacheDir: flags.cacheDir,
      force: flags.force,
      offline: flags.offline,
      noInstall: flags.noInstall,
    });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (result.ok) {
      const statsLine = result.stats
        ? `  Graph:         ${result.stats.nodeCount} Knoten, ${result.stats.edgeCount} Kanten, ${result.stats.communityCount} Communities, ${result.stats.fileCount} Dateien (${formatBytes(result.stats.graphBytes)})`
        : null;
      process.stdout.write(
        [
          `Graphify-Sync: ${result.action} (${result.state})`,
          `  Paket/Pin:     ${GRAPHIFY_PACKAGE}==${result.pinnedVersion} (installiert: ${result.installedVersion}${result.installedNow ? ", neu eingerichtet" : ""})`,
          `  Worktree:      ${result.repoRoot}`,
          `  HEAD:          ${result.headSha.slice(0, 12)} (relevante lokale Aenderungen: ${result.dirtyFileCount})`,
          `  Graph-Datei:   ${result.graphPath}`,
          ...(statsLine ? [statsLine] : []),
          ...(result.durationMs !== undefined ? [`  Laufzeit:      ${result.durationMs} ms`] : []),
          `  Hinweis:       ${result.reason}`,
          "",
        ].join("\n"),
      );
    } else {
      process.stderr.write(
        [
          `Graphify-Sync: ${result.action}`,
          `  Grund: ${result.reason}`,
          "  Fallback: Reguläre Codeanalyse (rg / direktes Dateilesen) verwenden; Build, Tests und CI bleiben unbeeinflusst.",
          "",
        ].join("\n"),
      );
    }
    process.exit(result.ok ? 0 : 1);
  }

  if (command === "query") {
    const res = queryGraph({
      cwd: flags.cwd,
      cacheDir: flags.cacheDir,
      autoSync: flags.autoSync,
      offline: flags.offline,
      noInstall: flags.noInstall,
      queryArgs: rest,
    });
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) {
      process.stderr.write(res.stderr.endsWith("\n") ? res.stderr : `${res.stderr}\n`);
    }
    process.exit(res.exitCode);
  }

  process.stderr.write(`Unbekannter Befehl: ${command}\n`);
  printUsage();
  process.exit(2);
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMainModule) {
  try {
    main();
  } catch (error) {
    process.stderr.write(
      `Graphify-Sync Fehler: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  }
}
