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

test("the tutor relay and real-path cloud verifier use one cloud attempt without local fallback", async () => {
  const [source, verifier] = await Promise.all([
    readFile(RESOURCE, "utf8"),
    readFile(LOCAL_VERIFIER, "utf8"),
  ]);

  assert.match(source, /TUTOR_RELAY_PRIMARY_MODEL:\s*["']gemma4:31b["']/);
  assert.doesNotMatch(source, /@local/);
  assert.match(source, /TUTOR_RELAY_FALLBACK_MODEL:\s*["']["']/);
  assert.match(source, /TUTOR_RELAY_REASONING_EFFORT:\s*["']none["']/);
  assert.match(source, /TUTOR_RELAY_SSH_HOST:\s*["']nas_192_168_178_81["']/);
  assert.match(
    verifier,
    /cloud:\s*\{[\s\S]*?TUTOR_RELAY_PRIMARY_MODEL:\s*["']gemma4:31b["'][\s\S]*?TUTOR_RELAY_FALLBACK_MODEL:\s*["']["'][\s\S]*?TUTOR_RELAY_REASONING_EFFORT:\s*["']none["'][\s\S]*?TUTOR_RELAY_SSH_HOST:\s*["']nas_192_168_178_81["'][\s\S]*?\}/,
  );
});
