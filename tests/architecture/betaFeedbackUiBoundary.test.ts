import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const capturePath = "apps/web/src/components/feedback/FeedbackCapture.tsx";
const submissionPath = "apps/web/src/lib/betaFeedbackSubmission.ts";

async function source(path: string): Promise<string> {
  return readFile(path, "utf8");
}

test("feedback capture uses authenticated beta delivery while preserving local fallback", async () => {
  const capture = await source(capturePath);
  const submission = await source(submissionPath);

  assert.match(capture, /persistBetaFeedback/);
  assert.match(capture, /retryBetaFeedback/);
  assert.doesNotMatch(capture, /saveFeedbackRecord\(/);
  assert.match(capture, /feedbackConfirmation\(issue, screenshotStatus\)/);
  assert.match(capture, /Nutzer- und\s+Mandantenzuordnung erfolgen\s+serverseitig/);
  assert.match(submission, /saveFeedbackRecord\(/);
  assert.match(submission, /return retryBetaFeedback\(record\)/);
});

test("feedback retry reuses the same local record id instead of creating another record", async () => {
  const capture = await source(capturePath);
  const submission = await source(submissionPath);
  const retryBody = submission.match(
    /export async function retryBetaFeedback[\s\S]*?\n}\n\n\/\*\*/,
  )?.[0];

  assert.match(capture, /pendingRecord && pendingRecord\.text === normalizedText/);
  assert.match(capture, /await retryBetaFeedback\(pendingRecord\)/);
  assert.match(submission, /submitInbox: submitBetaFeedback/);
  assert.ok(retryBody, "retryBetaFeedback implementation must be present");
  assert.doesNotMatch(retryBody, /saveFeedbackRecord\(/);
});

test("selected screenshot delivery precedes issue creation and failures preserve the retry record", async () => {
  const capture = await source(capturePath);
  const submission = await source(submissionPath);
  const delivery = await source("apps/web/src/lib/feedbackDelivery.ts");

  assert.match(capture, /Erst „Senden“ überträgt/);
  assert.ok(
    delivery.indexOf("await services.attachments.store(record)") <
      delivery.indexOf("await services.createIssue(record)"),
  );
  assert.match(delivery, /Der Screenshot ist noch nicht bestätigt/);
  assert.match(submission, /options: SaveFeedbackOptions/);
});
