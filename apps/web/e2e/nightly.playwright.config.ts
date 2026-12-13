import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { defineConfig } from "@playwright/test";
import cloudConfig from "./cloud.playwright.config";

const releaseSha = process.env.CLOUD_RELEASE_SHA?.trim();
if (!releaseSha || !/^[a-f0-9]{40}$/i.test(releaseSha)) {
  throw new Error("CLOUD_RELEASE_SHA must be the exact 40-character deploy commit.");
}

// A release SHA in the JSON report is not proof that its test source was checked out.
// Verify both the actual commit and the tracked worktree before running any cloud test.
let checkoutSha: string;
let trackedChanges: string;
let untrackedCloudSources: string;
try {
  checkoutSha = execFileSync("git", ["rev-parse", "--verify", "HEAD"], {
    encoding: "utf8",
    timeout: 10_000,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  trackedChanges = execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], {
    encoding: "utf8",
    timeout: 10_000,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  // A copied untracked Nightly config must not attest a deploy commit which never shipped it.
  execFileSync(
    "git",
    ["ls-files", "--error-unmatch", "--", "apps/web/e2e/nightly.playwright.config.ts"],
    {
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  // Playwright discovers untracked specs. Block extra unversioned test and helper code,
  // while ignoring generated reports and browser output outside these source folders.
  untrackedCloudSources = execFileSync(
    "git",
    [
      "ls-files",
      "--others",
      "--exclude-standard",
      "--",
      "apps/web/e2e/cloud-tests",
      "apps/web/e2e/helpers",
      "apps/web/e2e/fixtures",
      "apps/web/e2e/nightly.playwright.config.ts",
      "apps/web/e2e/cloud.playwright.config.ts",
      "apps/web/e2e/tsconfig.cloud.json",
      "apps/web/e2e/cloud-env.d.ts",
    ],
    { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
} catch {
  throw new Error("Nightly requires a readable Git checkout of the exact deployed commit.");
}
if (
  checkoutSha.toLowerCase() !== releaseSha.toLowerCase() ||
  trackedChanges ||
  untrackedCloudSources
) {
  throw new Error("Nightly requires a clean checkout whose HEAD equals CLOUD_RELEASE_SHA.");
}

const reportDir = resolve(process.env.NIGHTLY_REPORT_DIR ?? "/tmp/ai-train-lab-nightly");

export default defineConfig(cloudConfig, {
  reporter: [
    ["line"],
    ["junit", { outputFile: resolve(reportDir, "junit.xml") }],
    ["html", { outputFolder: resolve(reportDir, "html"), open: "never" }],
    ["./cloud-tests/user-journeys/nightly-reporter.ts"],
  ],
});
