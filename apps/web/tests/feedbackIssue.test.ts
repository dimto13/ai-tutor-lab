import assert from "node:assert/strict";
import test from "node:test";
import { feedbackConfirmation, verifiedFeedbackIssue } from "../src/lib/feedbackIssue.ts";

test("only server-confirmed issue numbers and repository URLs are shown", () => {
  const result = {
    status: "created",
    issueNumber: 123,
    issueUrl: "https://github.com/dimto13/ai-tutor-lab/issues/123",
  };
  assert.deepEqual(verifiedFeedbackIssue(result), { number: 123, url: result.issueUrl });
  for (const value of [
    null,
    { ...result, status: "pending" },
    { ...result, issueNumber: -1 },
    { ...result, issueNumber: 1.5 },
    { ...result, issueUrl: "https://other.example/123" },
  ]) {
    assert.equal(verifiedFeedbackIssue(value), null);
  }
  assert.doesNotMatch(feedbackConfirmation(), /Issue/);
  assert.match(feedbackConfirmation(verifiedFeedbackIssue(result)!), /#123/);
});
