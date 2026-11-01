import type { FeedbackRecord } from "./feedbackStore.ts";
import type { FeedbackIssueReference, FeedbackScreenshotStatus } from "./feedbackIssue.ts";
import type { FeedbackAttachmentService } from "./feedbackAttachmentService.ts";

interface FeedbackDeliveryServices {
  submitInbox(record: FeedbackRecord): Promise<{ ok: true; duplicate: boolean } | { ok: false }>;
  attachments: Pick<FeedbackAttachmentService, "store">;
  createIssue(record: FeedbackRecord): Promise<FeedbackIssueReference | null>;
}

/** A receipt is issued only after each selected piece has durable confirmation. */
export async function deliverFeedback(
  record: FeedbackRecord,
  services: FeedbackDeliveryServices,
): Promise<
  | {
      ok: true;
      duplicate: boolean;
      issue?: FeedbackIssueReference;
      screenshotStatus: FeedbackScreenshotStatus;
    }
  | { ok: false; error: string; screenshotStatus: FeedbackScreenshotStatus }
> {
  let screenshotStatus: FeedbackScreenshotStatus = record.screenshot ? "unconfirmed" : "none";
  const inbox = await services.submitInbox(record);
  if (!inbox.ok)
    return {
      ok: false,
      screenshotStatus,
      error: "Feedback ist lokal gesichert, konnte aber nicht an die Beta-Inbox gesendet werden.",
    };
  if (!(await services.attachments.store(record)))
    return {
      ok: false,
      screenshotStatus,
      error:
        "Dein Meldungstext ist angekommen. Der Screenshot ist noch nicht bestätigt. Mit „Erneut senden“ versuchen wir es noch einmal. Es entsteht keine doppelte Meldung.",
    };
  screenshotStatus = record.screenshot ? "confirmed" : "none";
  if (record.kind !== "problem") return { ok: true, duplicate: inbox.duplicate, screenshotStatus };
  const issue = await services.createIssue(record);
  if (!issue)
    return {
      ok: false,
      screenshotStatus,
      error:
        "Deine Meldung ist in der geschützten Beta-Inbox angekommen. Die Zuordnung zum Team wurde noch nicht bestätigt. Bitte erneut senden; deine Meldung wird dabei nicht doppelt gespeichert.",
    };
  return { ok: true, duplicate: inbox.duplicate, issue, screenshotStatus };
}
