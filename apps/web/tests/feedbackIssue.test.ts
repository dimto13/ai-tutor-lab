import assert from "node:assert/strict";
import test from "node:test";
import { feedbackConfirmation, verifiedFeedbackIssue } from "../src/lib/feedbackIssue.ts";

test("only a verified delivery exposes an opaque receipt, never a private repository link", () => {
  const result = {
    status: "created",
    issueNumber: 123,
    issueUrl: "https://github.com/dimto13/ai-tutor-lab/issues/123",
    reference: `feedback-ref:${"a".repeat(64)}`,
  };
  assert.deepEqual(verifiedFeedbackIssue(result), { reference: result.reference });
  for (const value of [
    null,
    { ...result, status: "pending" },
    { ...result, issueNumber: -1 },
    { ...result, issueNumber: 1.5 },
    { ...result, issueUrl: "https://other.example/123" },
    { ...result, reference: "#123" },
    { ...result, reference: undefined },
  ]) {
    assert.equal(verifiedFeedbackIssue(value), null);
  }
  assert.doesNotMatch(feedbackConfirmation(), /Issue/);
  assert.doesNotMatch(feedbackConfirmation(verifiedFeedbackIssue(result)!), /#123|GitHub|https:/);
  assert.match(feedbackConfirmation(verifiedFeedbackIssue(result)!), /bestätigt/);
});
