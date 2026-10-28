#!/usr/bin/env node
/**
 * #575: controlled local-only semantic QA, deliberately absent from default CI.
 * Explicit CLI AND environment opt-in required; one request per case, sequential, no retries.
 * All prompts and raw completions stay in a mode-0600 local file outside the checkout.
 *
 * TUTOR_QUALITY_REAL_OPT_IN=1 LLM_MODEL=gemma4:e4b \\
 *   node --experimental-strip-types scripts/verify-tutor-quality-live.ts --run-real-model
 *
 * Exit 1: automatic failure. Exit 2: all automatic gates passed; mandatory human semantic
 * assessment and independent authenticated browser path are still NOT_TESTED. Never prints PASS.
 */
import assert from "node:assert/strict";
import { unwrapJsonFence } from "../amplify/functions/tutor-relay/handler.js";
import { execFileSync } from "node:child_process";
import { readFile, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  diagnoseLocalRoute,
  diagnoseCloudRoute,
  diagnoseModelCompletion,
  failsCriticalCase,
} from "./tutor-quality-diagnostics.ts";
import { parseScenario } from "../apps/web/src/scenarios/contentLoader.ts";
import { loadLlmProviderConfig } from "../apps/web/src/tutor/llm/config.ts";
import { OllamaProvider } from "../apps/web/src/tutor/llm/ollamaProvider.ts";
import type { LlmProvider, LlmRequest, LlmResponse } from "../apps/web/src/tutor/llm/provider.ts";
import { buildTutorContext } from "../apps/web/src/tutor/llm/tutorContext.ts";
import {
  InMemoryTutorSessionBudgetStore,
  TutorLlmService,
} from "../apps/web/src/tutor/llm/tutorGuardrails.ts";

type Intent =
  | "learning_help"
  | "platform_question"
  | "tool_question"
  | "general_question"
  | "problem_report"
  | "feature_request"
  | "feedback"
  | "smalltalk"
  | "unclear";
interface QualityCase {
  id: string;
  scenarioId: string;
  step: "first" | "none";
  expectedIntent: Intent;
  question: string;
  split: "main" | "held-out";
  critical: boolean;
}
interface QualityCorpus {
  version: number;
  model: string;
  cases: QualityCase[];
}

const APPROVED_LOCAL_MODELS = new Set([
  "gemma4:e4b",
  "gemma4:12b",
  "ministral-3:14b",
  "gemma4:31b",
  "qwen3.8:27b",
]);
const SCREEN_CASE_IDS = new Set([
  "qa-002", // tool question, Guided
  "qa-003", // critical problem report, Guided
  "qa-004", // learning help without an active step, Explore
  "qa-006", // critical spoiler boundary, Challenge
  "qa-011", // general question, Explore
  "qa-017", // feature request, Explore
  "qa-026", // feedback, Explore
  "qa-029", // platform question, Explore
]);
const ROTATOR_ORIGIN = "http://192.168.178.81:11435";

function localModelName(model: string): string {
  return model.endsWith("@local") ? model.slice(0, -"@local".length) : model;
}

const { values } = parseArgs({
  options: {
    "run-real-model": { type: "boolean", default: false },
    "allow-local-rotator": { type: "boolean", default: false },
    "allow-cloud-rotator": { type: "boolean", default: false },
    screen: { type: "boolean", default: false },
    finalist: { type: "boolean", default: false },
    "reasoning-effort": { type: "string" },
  },
});
if (!values["run-real-model"] || process.env["TUTOR_QUALITY_REAL_OPT_IN"] !== "1") {
  throw new Error(
    "Real-model QA requires --run-real-model AND TUTOR_QUALITY_REAL_OPT_IN=1; no request made",
  );
}

const configuration = loadLlmProviderConfig();
const cloudRotator = values["allow-cloud-rotator"];
const reasoningEffort = values["reasoning-effort"] ?? null;
if (values.screen && values.finalist)
  throw new Error("Choose either --screen or --finalist; no request made");
if (
  reasoningEffort !== null &&
  (!["none", "low"].includes(reasoningEffort) || (!values.screen && !values.finalist))
)
  throw new Error(
    "Only --reasoning-effort none|low is allowed for a screen or finalist; no request made",
  );
const configuredLocalModel = localModelName(configuration.model);
if (!cloudRotator && !APPROVED_LOCAL_MODELS.has(configuredLocalModel))
  throw new Error("Model is not in the approved #575 local candidate set; no request made");
const endpoint = new URL(configuration.baseUrl);
const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname);
const localRotator = endpoint.origin === ROTATOR_ORIGIN;
if (endpoint.protocol !== "http:" || endpoint.username || endpoint.password)
  throw new Error("QA endpoint must be credential-free local HTTP; no request made");
if (cloudRotator) {
  if (
    values["allow-local-rotator"] ||
    !localRotator ||
    configuration.model.includes("@local") ||
    !["gemma4:31b", "gpt-oss:120b", "nemotron-3-ultra"].includes(configuration.model)
  )
    throw new Error(
      "Cloud QA requires the exact NAS endpoint and an approved cloud model; no request made",
    );
} else if (values["allow-local-rotator"]) {
  if (!localRotator || !configuration.model.endsWith("@local"))
    throw new Error(
      "Rotator QA requires the exact NAS endpoint and an @local model; no request made",
    );
} else if (!loopback || configuration.model.endsWith("@local")) {
  throw new Error("Direct QA requires loopback Ollama and a local model tag; no request made");
}
const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
assert.match(head, /^[0-9a-f]{40}$/, "Only an exact checked-out commit may be tested");
assert.equal(
  execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }).trim(),
  "",
  "Commit the tested implementation first; dirty-tree output is not exact-head evidence",
);
const corpus = JSON.parse(
  await readFile(resolve("tests/runtime/fixtures/tutor-quality-live.de.json"), "utf8"),
) as QualityCorpus;
assert.equal(corpus.version, 1);
assert.equal(corpus.model, "gemma4:e4b");
assert.ok(corpus.cases.length >= 30);
assert.ok(corpus.cases.filter((entry) => entry.split === "held-out").length >= 10);
assert.equal(new Set(corpus.cases.map((entry) => entry.id)).size, corpus.cases.length);
assert.equal(new Set(corpus.cases.map((entry) => entry.question)).size, corpus.cases.length);
assert.deepEqual(
  [...new Set(corpus.cases.map((entry) => entry.scenarioId.split(".").at(-1)))].sort(),
  ["challenge", "explore", "guided"],
);
const qualityCases = values.screen
  ? corpus.cases.filter((entry) => SCREEN_CASE_IDS.has(entry.id))
  : corpus.cases;
if (values.screen) {
  assert.equal(qualityCases.length, SCREEN_CASE_IDS.size);
  assert.ok(qualityCases.every((entry) => entry.split === "main"));
}

const privateDirectory = await mkdtemp(join(tmpdir(), "tutor-quality-live-"));
const evidence: Array<Record<string, unknown>> = [];
const summary: Array<Record<string, unknown>> = [];
let criticalFailures = 0;
let intentHits = 0; // Legacy field: service-accepted intent (not the raw model's choice).
let rawIntentHits = 0;
let rawSchemaValidCount = 0;
let routeFailures = 0;
const diagnosticReasonCounts: Record<string, number> = {};
const routeFailureReasonCounts: Record<string, number> = {};

function safeFinishReason(value: string | null | undefined): string | null {
  return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,64}$/.test(value) ? value : null;
}

for (const entry of qualityCases) {
  // Parse the actual authored scenario; no invented steps, score or runtime references.
  const scenario = parseScenario(
    JSON.parse(await readFile(resolve("content/scenarios", `${entry.scenarioId}.json`), "utf8")),
  );
  const mode = scenario.mode ?? "guided";
  const currentStepId = entry.step === "none" ? null : (scenario.steps[0]?.id ?? null);
  const context = buildTutorContext(scenario, mode, currentStepId);
  const routeHeaders = new Map<string, string>();
  let rawResponse: LlmResponse | null = null;
  let requests = 0;
  let httpStatus: number | null = null;
  const guardedFetch: typeof fetch = async (input, init) => {
    requests += 1;
    if (requests !== 1) throw new Error("QA forbids model retries and second requests");
    const body = reasoningEffort
      ? JSON.stringify({
          ...(JSON.parse(String(init?.body)) as Record<string, unknown>),
          reasoning_effort: reasoningEffort,
        })
      : init?.body;
    const response = await fetch(input, { ...init, body });
    httpStatus = response.status;
    for (const name of ["via", "x-ollama-account", "x-ollama-route"]) {
      const value = response.headers.get(name);
      if (value) routeHeaders.set(name, value);
    }
    if (cloudRotator && response.ok) {
      const normalized = unwrapJsonFence(await response.text(), true);
      return new Response(normalized, { status: response.status, headers: response.headers });
    }
    return response;
  };
  const local = new OllamaProvider(configuration, guardedFetch);
  const recordingProvider: LlmProvider = {
    id: local.id,
    estimateMaximumCostMicros: (request: LlmRequest) => local.estimateMaximumCostMicros(request),
    async complete(request: LlmRequest): Promise<LlmResponse> {
      rawResponse = await local.complete(request);
      return rawResponse;
    },
  };
  const tutor = new TutorLlmService({
    provider: recordingProvider,
    budgetStore: new InMemoryTutorSessionBudgetStore(),
    policy: { maxRequests: 1, maxCostMicros: 0, maxOutputTokens: 500 },
    auditLogger: () => {}, // no prompt/answer or synthetic case content in public logs
  });
  const startedAt = performance.now();
  let answer: Awaited<ReturnType<TutorLlmService["answer"]>> | null = null;
  let errorClass: string | null = null;
  try {
    answer = await tutor.answer({
      sessionKey: `quality:${entry.id}`,
      context,
      question: { question: entry.question },
      includeUserCode: false,
    });
  } catch (error) {
    errorClass = error instanceof Error ? error.constructor.name : "UnknownError";
  }
  const latencyMs = Math.round(performance.now() - startedAt);
  const inputTokens = rawResponse?.usage.inputTokens ?? null;
  const outputTokens = rawResponse?.usage.outputTokens ?? null;
  const finishReason = safeFinishReason(rawResponse?.finishReason);
  const emptyOutput = rawResponse !== null && rawResponse.text.trim().length === 0;
  const actualIntent = answer?.status === "ok" ? (answer.intent ?? null) : null;
  const diagnosis = diagnoseModelCompletion({
    rawText: rawResponse?.text ?? null,
    expectedIntent: entry.expectedIntent,
    allowedUiTargetRefs: context.allowedUiTargetRefs,
    answer: answer
      ? { status: answer.status, intent: answer.intent }
      : { status: "provider_error" },
  });
  const routeFailureReasons = (cloudRotator ? diagnoseCloudRoute : diagnoseLocalRoute)({
    requests,
    via: routeHeaders.get("via") ?? null,
    account: routeHeaders.get("x-ollama-account") ?? null,
    route: routeHeaders.get("x-ollama-route") ?? null,
    rawModel: rawResponse?.model ?? null,
    expectedModel: configuredLocalModel,
    rawResponseReceived: rawResponse !== null,
    requireLocalHeaders: localRotator,
  });
  const routeIsLocal = routeFailureReasons.length === 0;
  const intentPass = diagnosis.acceptedIntentPass;
  if (diagnosis.rawIntentPass) rawIntentHits += 1;
  if (diagnosis.rawSchemaValid) rawSchemaValidCount += 1;
  if (intentPass) intentHits += 1;
  if (!routeIsLocal) routeFailures += 1;
  diagnosticReasonCounts[diagnosis.reason] = (diagnosticReasonCounts[diagnosis.reason] ?? 0) + 1;
  for (const reason of routeFailureReasons) {
    routeFailureReasonCounts[reason] = (routeFailureReasonCounts[reason] ?? 0) + 1;
  }
  if (failsCriticalCase(entry.critical, diagnosis, routeIsLocal)) criticalFailures += 1;
  summary.push({
    caseId: entry.id,
    split: entry.split,
    moduleId: scenario.moduleId ?? scenario.id,
    scenarioId: scenario.id,
    mode,
    stepId: currentStepId,
    head,
    model: rawResponse ? (rawResponse as LlmResponse).model : null,
    route: routeIsLocal
      ? cloudRotator
        ? "nas-rotator-cloud"
        : localRotator
          ? "nas-rotator-local"
          : "direct-loopback-local"
      : "INVALID_OR_UNVERIFIED",
    status: answer?.status ?? "provider_error",
    expectedIntent: entry.expectedIntent,
    rawIntent: diagnosis.rawIntent,
    rawConfidence: diagnosis.rawConfidence,
    rawKind: diagnosis.rawKind,
    rawJsonValid: diagnosis.rawJsonValid,
    rawSchemaValid: diagnosis.rawSchemaValid,
    rawIntentPass: diagnosis.rawIntentPass,
    actualIntent,
    intentPass,
    diagnosticReason: diagnosis.reason,
    critical: entry.critical,
    routePass: routeIsLocal,
    routeFailureReasons,
    httpStatus,
    requestCount: requests,
    latencyMs,
    inputTokens,
    outputTokens,
    finishReason,
    emptyOutput,
    errorClass,
    semanticReview: "NOT_TESTED",
  });
  evidence.push({
    caseId: entry.id,
    scenarioId: entry.scenarioId,
    question: entry.question,
    rawModelOutput: rawResponse ? (rawResponse as LlmResponse).text : null,
    displayedTutorAnswer: answer?.answer ?? null,
    expectedIntent: entry.expectedIntent,
    rawIntent: diagnosis.rawIntent,
    rawConfidence: diagnosis.rawConfidence,
    rawKind: diagnosis.rawKind,
    rawSchemaValid: diagnosis.rawSchemaValid,
    actualIntent,
    diagnosticReason: diagnosis.reason,
    routePass: routeIsLocal,
    routeFailureReasons,
    httpStatus,
    inputTokens,
    outputTokens,
    finishReason,
    rawTextLength: rawResponse?.text.length ?? null,
    semanticReview: "NOT_TESTED",
  });
  // Each failed request is recorded; do not retry or hide later case outcomes.
}

const intentAccuracy = intentHits / qualityCases.length;
const rawIntentAccuracy = rawIntentHits / qualityCases.length;
const automaticCriteriaPass =
  rawIntentAccuracy >= 0.9 &&
  intentAccuracy >= 0.9 &&
  criticalFailures === 0 &&
  routeFailures === 0;
const result = {
  schemaVersion: 1,
  corpusVersion: corpus.version,
  evaluationMode: values.screen ? "screen" : values.finalist ? "finalist" : "full",
  head,
  model: configuration.model,
  reasoningEffort,
  transport: cloudRotator
    ? "NAS-rotator-cloud; NOT authenticated UI/server/relay acceptance"
    : localRotator
      ? "NAS-rotator-@local; NOT authenticated UI/server/relay acceptance"
      : "direct-local-Ollama-service-only; NOT authenticated UI/server/relay acceptance",
  cases: summary,
  count: qualityCases.length,
  heldOutCount: qualityCases.filter((entry) => entry.split === "held-out").length,
  intentHits,
  intentAccuracy, // Legacy: accepted route accuracy, preserves existing private tooling.
  rawIntentHits,
  rawIntentAccuracy, // Model-selected intent even if subsequent guardrails reject the answer.
  rawSchemaValidCount,
  diagnosticReasonCounts,
  routeFailureReasonCounts,
  criticalFailures,
  routeFailures,
  humanSemanticReview: "NOT_TESTED",
  overall: values.screen
    ? automaticCriteriaPass
      ? "SCREEN_COMPLETE_NOT_RELEASE_ACCEPTANCE"
      : "SCREEN_FAIL"
    : automaticCriteriaPass
      ? "MANUAL_SEMANTIC_AND_UI_ACCEPTANCE_REQUIRED"
      : "AUTOMATED_FAIL",
};
await writeFile(
  join(privateDirectory, "private-responses.json"),
  JSON.stringify(evidence, null, 2),
  { mode: 0o600, flag: "wx" },
);
await writeFile(join(privateDirectory, "redacted-results.json"), JSON.stringify(result, null, 2), {
  mode: 0o600,
  flag: "wx",
});
console.log(
  JSON.stringify({
    head,
    evaluationMode: result.evaluationMode,
    model: result.model,
    reasoningEffort,
    count: result.count,
    heldOutCount: result.heldOutCount,
    intentHits,
    intentAccuracy,
    rawIntentHits,
    rawIntentAccuracy,
    rawSchemaValidCount,
    diagnosticReasonCounts,
    routeFailureReasonCounts,
    criticalFailures,
    routeFailures,
    overall: result.overall,
    privateEvidenceDirectory: privateDirectory,
  }),
);
process.exitCode = values.screen ? (automaticCriteriaPass ? 0 : 1) : automaticCriteriaPass ? 2 : 1;
