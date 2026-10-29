import type { FeedbackRecord } from "./feedbackStore";

export interface FeedbackReport {
  reference: string;
  text: string;
  scenarioId: string;
  mode: string;
  screenshotDataUrl: string | null;
}

/** No provider types or storage URLs escape this boundary. */
export interface FeedbackAttachmentService {
  store(record: FeedbackRecord): Promise<boolean>;
  readReport(reference: string): Promise<FeedbackReport>;
}
