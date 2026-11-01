import { generateClient } from "aws-amplify/data";
import type { Schema } from "../../../../amplify/data/resource";
import type { FeedbackAttachmentService } from "../lib/feedbackAttachmentService";
import { normalizeScreenshotPng } from "../lib/feedbackPng.ts";

interface ScreenshotClient {
  storeBetaFeedbackScreenshot(args: { clientId: string; dataUrl: string }): Promise<{
    data?: boolean | null;
    errors?: readonly unknown[];
  }>;
}

/** Also repairs retries of older locally saved Safari captures, with the same client id. */
export async function storeFeedbackScreenshotWithClient(
  client: ScreenshotClient,
  record: Parameters<FeedbackAttachmentService["store"]>[0],
): Promise<boolean> {
  if (!record.screenshot) return true;
  try {
    const { data, errors } = await client.storeBetaFeedbackScreenshot({
      clientId: record.id,
      dataUrl: normalizeScreenshotPng(record.screenshot.dataUrl),
    });
    return data === true && !errors?.length;
  } catch {
    return false;
  }
}

let client: ReturnType<typeof generateClient<Schema>> | null = null;
function feedbackClient() {
  // Lazy so importing an SSR/UI module never precedes Amplify configuration.
  return (client ??= generateClient<Schema>());
}

export const feedbackAttachments: FeedbackAttachmentService = {
  async store(record) {
    if (!record.screenshot) return true;
    try {
      return await storeFeedbackScreenshotWithClient(feedbackClient().mutations, record);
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
