import assert from "node:assert/strict";
import test from "node:test";
import { deliverFeedback } from "../src/lib/feedbackDelivery.ts";
import type { FeedbackRecord } from "../src/lib/feedbackStore.ts";

const record: FeedbackRecord = {
  id: "same-report",
  kind: "problem",
  source: "tutor",
  text: "synthetic",
  context: {
    scenarioId: "s",
    stepId: null,
    mode: "guided",
    runtimeAdapterId: null,
    runtime: null,
    appVersion: "test",
    commit: "test",
    timestamp: "2026-10-29T00:00:00Z",
  },
};
test("a failed selected upload prevents issue creation and retry reuses the same durable report", async () => {
  const selected: FeedbackRecord = {
    ...record,
    screenshot: {
      kind: "screenshot",
      mediaType: "image/png",
      width: 24,
      height: 12,
      capturedArea: "training-surface",
      dataUrl:
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABgAAAAMCAYAAAB4MH11AAAAAXNSR0IArs4c6QAAAARzQklUCAgICHwIZIgAAAA0SURBVDiNY5QWUfvPQEPAREvDGRgYGFhgjI0lN3Eq8u9RJ9sCmvtg1AKCgHHIJ9NRCwgCAOpiBcHLdHq2AAAAAElFTkSuQmCC",
    },
  };
  const calls: string[] = [];
  let uploadOk = false;
  const reference = `feedback-ref:${"a".repeat(64)}`;
  const services = {
    async submitInbox(r: FeedbackRecord) {
      assert.equal(r, selected);
      calls.push("inbox");
      return { ok: true as const, duplicate: calls.length > 1 };
    },
    attachments: {
      async store(r: FeedbackRecord) {
        assert.equal(r, selected);
        calls.push("image");
        return uploadOk;
      },
    },
    async createIssue(r: FeedbackRecord) {
      assert.equal(r, selected);
      calls.push("issue");
      return { reference };
    },
  };
  const failed = await deliverFeedback(selected, services);
  assert.equal(failed.ok, false);
  assert.equal(failed.screenshotStatus, "unconfirmed");
  assert.deepEqual(calls, ["inbox", "image"]);
  uploadOk = true;
  assert.deepEqual(await deliverFeedback(selected, services), {
    ok: true,
    duplicate: true,
    issue: { reference },
    screenshotStatus: "confirmed",
  });
  assert.deepEqual(calls, ["inbox", "image", "inbox", "image", "issue"]);
});
test("inbox rejection stops all later delivery, ordinary feedback never creates issues, unconfirmed issues never produce receipts", async () => {
  let writes = 0;
  const services = {
    async submitInbox() {
      return { ok: false as const };
    },
    attachments: {
      async store() {
        writes++;
        return true;
      },
    },
    async createIssue() {
      writes++;
      return null;
    },
  };
  assert.equal((await deliverFeedback(record, services)).ok, false);
  assert.equal(writes, 0);
  const accepted = {
    ...services,
    async submitInbox() {
      return { ok: true as const, duplicate: false };
    },
  };
  assert.deepEqual(await deliverFeedback({ ...record, kind: "general" }, accepted), {
    ok: true,
    duplicate: false,
    screenshotStatus: "none",
  });
  assert.equal(writes, 1);
  assert.equal((await deliverFeedback(record, accepted)).ok, false);
  assert.equal(writes, 3);
});
