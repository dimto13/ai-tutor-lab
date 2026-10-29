import { generateClient } from "aws-amplify/data";
import type { Schema } from "../../../../amplify/data/resource";
import type { FeedbackAttachmentService } from "../lib/feedbackAttachmentService";

export const feedbackAttachments: FeedbackAttachmentService = {
  async store(record) {
    if (!record.screenshot) return true;
    try {
      const { data, errors } = await generateClient<Schema>().mutations.storeBetaFeedbackScreenshot(
        {
          clientId: record.id,
          dataUrl: record.screenshot.dataUrl,
        },
      );
      return data === true && !errors?.length;
    } catch {
      return false;
    }
  },
  async readReport(reference) {
    const { data, errors } = await generateClient<Schema>().queries.readBetaFeedbackReport({
      reference,
    });
    if (errors?.length || !data)
      throw new Error("Meldung nicht verfügbar oder Zugriff nicht erlaubt.");
    return { ...data, screenshotDataUrl: data.screenshotDataUrl ?? null };
  },
};
