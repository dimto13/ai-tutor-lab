import { generateClient } from "aws-amplify/data";
import type { Schema } from "../../../../amplify/data/resource";
import type { FeedbackAttachmentService } from "../lib/feedbackAttachmentService";

let client: ReturnType<typeof generateClient<Schema>> | null = null;
function feedbackClient() {
  // Lazy so importing an SSR/UI module never precedes Amplify configuration.
  return (client ??= generateClient<Schema>());
}

export const feedbackAttachments: FeedbackAttachmentService = {
  async store(record) {
    if (!record.screenshot) return true;
    try {
      const { data, errors } = await feedbackClient().mutations.storeBetaFeedbackScreenshot({
        clientId: record.id,
        dataUrl: record.screenshot.dataUrl,
      });
      return data === true && !errors?.length;
    } catch {
      return false;
    }
  },
  async readReport(reference) {
    const { data, errors } = await feedbackClient().queries.readBetaFeedbackReport({
      reference,
    });
    if (errors?.length || !data)
      throw new Error("Meldung nicht verfügbar oder Zugriff nicht erlaubt.");
    return { ...data, screenshotDataUrl: data.screenshotDataUrl ?? null };
  },
};
