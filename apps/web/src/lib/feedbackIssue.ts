export interface FeedbackIssueReference {
  reference: string;
}

export type FeedbackScreenshotStatus = "none" | "unconfirmed" | "confirmed";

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
  const reference = result["reference"];
  return result["issueUrl"] === url &&
    typeof reference === "string" &&
    /^feedback-ref:[a-f0-9]{64}$/.test(reference)
    ? { reference }
    : null;
}

export function feedbackConfirmation(
  issue?: FeedbackIssueReference,
  screenshotStatus?: FeedbackScreenshotStatus,
): string {
  const message = issue
    ? "Danke! Deine Meldung wurde bestätigt und ist beim Team angekommen. Dein Trainingsfortschritt bleibt unverändert."
    : "Danke! Deine Meldung ist beim Team angekommen. Dein Trainingsfortschritt bleibt unverändert.";
  if (screenshotStatus === "confirmed")
    return message + " Automatischer Screenshot wurde mitgesendet.";
  if (screenshotStatus === "none") return message + " Ohne Screenshot gesendet.";
  return message;
}
