import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

const RESOURCE = fileURLToPath(
  new URL("../../amplify/functions/tutor-relay/resource.ts", import.meta.url),
);
const LOCAL_VERIFIER = fileURLToPath(
  new URL("../../scripts/verify-tutor-relay-node.mjs", import.meta.url),
);

test("the closed-beta tutor relay and its real-path verifier use the proven local config", async () => {
  const [source, verifier] = await Promise.all([
    readFile(RESOURCE, "utf8"),
    readFile(LOCAL_VERIFIER, "utf8"),
  ]);

  assert.match(source, /TUTOR_RELAY_PRIMARY_MODEL:\s*["']gemma4:e4b@local["']/);
  assert.match(source, /TUTOR_RELAY_FALLBACK_MODEL:\s*["']["']/);
  assert.match(source, /TUTOR_RELAY_REASONING_EFFORT:\s*["']none["']/);
  assert.match(source, /TUTOR_RELAY_SSH_HOST:\s*["']nas_192_168_178_81["']/);
  assert.match(
    verifier,
    /local:\s*\{[\s\S]*?TUTOR_RELAY_PRIMARY_MODEL:\s*["']gemma4:e4b@local["'][\s\S]*?TUTOR_RELAY_FALLBACK_MODEL:\s*["']["'][\s\S]*?TUTOR_RELAY_REASONING_EFFORT:\s*["']none["'][\s\S]*?TUTOR_RELAY_SSH_HOST:\s*["']nas_192_168_178_81["'][\s\S]*?\}/,
  );
});
