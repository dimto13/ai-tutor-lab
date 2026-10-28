export interface FeedbackIssueReference {
  number: number;
  url: string;
}

/** Never display an issue number supplied by the model or an unverified external URL. */
export function verifiedFeedbackIssue(value: unknown): FeedbackIssueReference | null {
  if (!value || typeof value !== "object") return null;
  const result = value as Record<string, unknown>;
  const number = result["issueNumber"];
  if (
    result["status"] !== "created" ||
    typeof number !== "number" ||
    !Number.isSafeInteger(number) ||
    number < 1
  )
    return null;
  const url = `https://github.com/dimto13/ai-tutor-lab/issues/${number}`;
  return result["issueUrl"] === url ? { number, url } : null;
}

export function feedbackConfirmation(issue?: FeedbackIssueReference): string {
  return issue
    ? `Danke! Deine Meldung ist beim Team angekommen. GitHub-Issue #${issue.number} wurde bestätigt. Dein Trainingsfortschritt bleibt unverändert.`
    : "Danke! Deine Meldung ist beim Team angekommen. Dein Trainingsfortschritt bleibt unverändert.";
}
