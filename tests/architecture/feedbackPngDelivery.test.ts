import assert from "node:assert/strict";
import test from "node:test";
import { crc32 } from "node:zlib";
import { normalizeScreenshotPng } from "../../apps/web/src/lib/feedbackPng.ts";
import { deliverFeedback } from "../../apps/web/src/lib/feedbackDelivery.ts";
import { feedbackConfirmation } from "../../apps/web/src/lib/feedbackIssue.ts";
import { storeFeedbackScreenshotWithClient } from "../../apps/web/src/adapters/feedbackAttachmentService.ts";
import type { FeedbackRecord } from "../../apps/web/src/lib/feedbackStore.ts";
import { validateScreenshot } from "../../amplify/functions/feedback-issue/screenshot.js";

// Actual synthetic WebKit 26.5 canvas output: sRGB + sBIT, 24x12 RGBA pixels.
const webkitPng =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABgAAAAMCAYAAAB4MH11AAAAAXNSR0IArs4c6QAAAARzQklUCAgICHwIZIgAAAA0SURBVDiNY5QWUfvPQEPAREvDGRgYGFhgjI0lN3Eq8u9RJ9sCmvtg1AKCgHHIJ9NRCwgCAOpiBcHLdHq2AAAAAElFTkSuQmCC";

function chunks(dataUrl: string) {
  const png = Buffer.from(dataUrl.split(",")[1]!, "base64");
  const result: Array<{ name: string; bytes: Buffer }> = [];
  for (let at = 8; at + 12 <= png.length;) {
    const end = at + 12 + png.readUInt32BE(at);
    result.push({ name: png.toString("ascii", at + 4, at + 8), bytes: png.subarray(at, end) });
    at = end;
  }
  return result;
}

function withChunk(name: string) {
  const png = Buffer.from(webkitPng.split(",")[1]!, "base64");
  const chunk = Buffer.alloc(12);
  chunk.write(name, 4);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8)), 8);
  return (
    "data:image/png;base64," +
    Buffer.concat([png.subarray(0, -12), chunk, png.subarray(-12)]).toString("base64")
  );
}

function record(dataUrl = webkitPng): FeedbackRecord {
  return {
    id: "existing-local-safari-report",
    source: "tutor",
    kind: "problem",
    text: "synthetic report",
    context: {
      scenarioId: "vscode-basics.guided",
      stepId: "open-explorer",
      mode: "guided",
      runtimeAdapterId: null,
      runtime: null,
      appVersion: "test",
      commit: "test",
      timestamp: "2026-11-01T00:00:00Z",
    },
    screenshot: {
      kind: "screenshot",
      mediaType: "image/png",
      dataUrl,
      width: 24,
      height: 12,
      capturedArea: "training-surface",
    },
  };
}

test("real WebKit PNG is normalized for the unchanged server without altering pixels or accepted retry hashes", () => {
  assert.throws(() => validateScreenshot(webkitPng), /Invalid screenshot/);
  const normalized = normalizeScreenshotPng(webkitPng);
  assert.equal(validateScreenshot(normalized).width, 24);
  assert.equal(validateScreenshot(normalized).height, 12);
  assert.deepEqual(
    chunks(normalized).map((c) => c.name),
    ["IHDR", "sRGB", "IDAT", "IEND"],
  );
  assert.deepEqual(
    chunks(normalized).filter((c) => c.name === "IDAT"),
    chunks(webkitPng).filter((c) => c.name === "IDAT"),
  );
  assert.equal(normalizeScreenshotPng(normalized), normalized);
  assert.equal(
    validateScreenshot(normalizeScreenshotPng(normalized)).hash,
    validateScreenshot(normalized).hash,
  );
});

test("normalization cannot discard unknown critical chunks or repair corrupt pixel checksums", () => {
  assert.throws(() => normalizeScreenshotPng(withChunk("ABCD")), /Invalid screenshot/);
  const corrupted = Buffer.from(normalizeScreenshotPng(webkitPng).split(",")[1]!, "base64");
  const idat = corrupted.indexOf(Buffer.from("IDAT"));
  corrupted[idat + 5] = corrupted[idat + 5]! ^ 1;
  assert.throws(
    () =>
      validateScreenshot(
        normalizeScreenshotPng("data:image/png;base64," + corrupted.toString("base64")),
      ),
    /Invalid screenshot/,
  );
  assert.throws(() => normalizeScreenshotPng(webkitPng + "AAAA"));
  assert.throws(() => normalizeScreenshotPng("data:image/svg+xml;base64,PHN2Zy8+"));
});

test("retry normalizes an existing Safari report using its original client id and leaves the local record intact", async () => {
  const original = record();
  const calls: Array<{ clientId: string; dataUrl: string }> = [];
  const client = {
    async storeBetaFeedbackScreenshot(args: { clientId: string; dataUrl: string }) {
      validateScreenshot(args.dataUrl);
      calls.push(args);
      return { data: true };
    },
  };
  assert.equal(await storeFeedbackScreenshotWithClient(client, original), true);
  assert.equal(await storeFeedbackScreenshotWithClient(client, original), true);
  assert.equal(calls[0]!.clientId, original.id);
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(original.screenshot!.dataUrl, webkitPng);
  assert.equal(
    await storeFeedbackScreenshotWithClient(
      {
        async storeBetaFeedbackScreenshot() {
          return { data: true, errors: [{ message: "unconfirmed" }] };
        },
      },
      original,
    ),
    false,
  );
});

test("a selected image must be confirmed before issue creation; later issue failures retain the true image status", async () => {
  let uploads = false;
  let issueCalls = 0;
  const services = {
    submitInbox: async () => ({ ok: true as const, duplicate: true }),
    attachments: { store: async () => uploads },
    createIssue: async () => {
      issueCalls++;
      return null;
    },
  };
  const failed = await deliverFeedback(record(), services);
  assert.equal(failed.ok, false);
  assert.equal(failed.screenshotStatus, "unconfirmed");
  assert.equal(issueCalls, 0);
  uploads = true;
  const partial = await deliverFeedback(record(), services);
  assert.equal(partial.ok, false);
  assert.equal(partial.screenshotStatus, "confirmed");
  assert.equal(issueCalls, 1);
});

test("receipts explicitly distinguish a confirmed screenshot from a report sent without one", async () => {
  const issue = { reference: `feedback-ref:${"a".repeat(64)}` };
  const result = await deliverFeedback(record(), {
    submitInbox: async () => ({ ok: true, duplicate: false }),
    attachments: { store: async () => true },
    createIssue: async () => issue,
  });
  assert.equal(result.ok, true);
  assert.equal(result.screenshotStatus, "confirmed");
  assert.match(
    feedbackConfirmation(issue, result.screenshotStatus),
    /Automatischer Screenshot wurde mitgesendet/,
  );
  assert.match(feedbackConfirmation(issue, "none"), /Ohne Screenshot gesendet/);
  assert.doesNotMatch(feedbackConfirmation(issue, "unconfirmed"), /Screenshot wurde mitgesendet/);
});
