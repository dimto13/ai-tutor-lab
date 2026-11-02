import assert from "node:assert/strict";
import test from "node:test";
import { crc32 } from "node:zlib";
import type {
  AttributeValue,
  GetItemCommandInput,
  QueryCommandInput,
  UpdateItemCommandInput,
} from "@aws-sdk/client-dynamodb";
import { normalizeScreenshotPng } from "../../apps/web/src/lib/feedbackPng.ts";
import { deliverFeedback } from "../../apps/web/src/lib/feedbackDelivery.ts";
import { feedbackConfirmation } from "../../apps/web/src/lib/feedbackIssue.ts";
import { storeFeedbackScreenshotWithClient } from "../../apps/web/src/adapters/feedbackAttachmentService.ts";
import type { FeedbackRecord } from "../../apps/web/src/lib/feedbackStore.ts";
import { validateScreenshot } from "../../amplify/functions/feedback-issue/screenshot.js";
import { createFeedbackIssueHandler } from "../../amplify/functions/feedback-issue/handler.js";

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

function withChunk(name: string, data = Buffer.alloc(0)) {
  const png = Buffer.from(webkitPng.split(",")[1]!, "base64");
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length);
  chunk.write(name, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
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

test("raw legacy WebKit and browser-normalized PNGs have the same validated stored bytes and retry hash", () => {
  const normalized = normalizeScreenshotPng(webkitPng);
  assert.deepEqual(validateScreenshot(webkitPng), validateScreenshot(normalized));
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

test("server strips optional metadata only after checking its CRC and still rejects unknown critical chunks", () => {
  const expected = validateScreenshot(normalizeScreenshotPng(webkitPng));
  const withText = withChunk("tEXt", Buffer.from("Comment\0synthetic-private-metadata"));
  assert.deepEqual(validateScreenshot(withText), expected);
  assert.doesNotMatch(
    Buffer.from(validateScreenshot(withText).encoded, "base64").toString(),
    /synthetic-private-metadata|sBIT|tEXt/,
  );
  assert.throws(() => validateScreenshot(withChunk("ABCD")), /Invalid screenshot/);
  const invalidName = Buffer.from(withChunk("tEXt").split(",")[1]!, "base64");
  const textChunk = invalidName.indexOf(Buffer.from("tEXt"));
  invalidName[textChunk] = invalidName[textChunk]! | 0x80;
  invalidName.writeUInt32BE(crc32(invalidName.subarray(textChunk, textChunk + 4)), textChunk + 4);
  assert.throws(
    () => validateScreenshot("data:image/png;base64," + invalidName.toString("base64")),
    /Invalid screenshot/,
  );
  const corrupted = Buffer.from(webkitPng.split(",")[1]!, "base64");
  const sbit = corrupted.indexOf(Buffer.from("sBIT"));
  corrupted[sbit + 4] = corrupted[sbit + 4]! ^ 1;
  assert.throws(
    () => validateScreenshot("data:image/png;base64," + corrupted.toString("base64")),
    /Invalid screenshot/,
  );
});

test("legacy upload through the real handler and a new-client retry expose the same sanitized image to authorized triage", async () => {
  type Input = GetItemCommandInput & UpdateItemCommandInput & QueryCommandInput;
  const stored: Record<string, AttributeValue> = {
    userId: { S: "user-a" },
    tenantId: { S: "tenant-a" },
    kind: { S: "problem" },
    text: { S: "synthetic report" },
    scenarioId: { S: "vscode-basics.guided" },
    mode: { S: "guided" },
    expiresAtEpochSeconds: { N: "9999999999" },
  };
  const writes: Input[] = [];
  const handler = createFeedbackIssueHandler({
    env: { FEEDBACK_TABLE_NAME: "inbox" },
    now: () => 1000,
    async send(command: { input: Input; constructor: { name: string } }) {
      if (command.constructor.name === "GetItemCommand") return { Item: { ...stored } };
      if (command.constructor.name === "QueryCommand") return { Items: [{ ...stored }] };
      const values = command.input.ExpressionAttributeValues!;
      if (stored["screenshotHash"]?.S && stored["screenshotHash"].S !== values[":hash"]!.S)
        throw new Error("ConditionalCheckFailed");
      for (const [field, value] of [
        ["screenshotPng", ":png"],
        ["screenshotHash", ":hash"],
        ["issueReference", ":reference"],
      ])
        stored[field!] = values[value!]!;
      writes.push(command.input);
      return {};
    },
  });
  const identity = { sub: "user-a", groups: ["tenant:tenant-a"] };
  const upload = (args: { clientId: string; dataUrl: string }) =>
    handler({
      identity,
      info: { fieldName: "storeBetaFeedbackScreenshot" },
      arguments: args,
    });
  const original = record();
  assert.equal(await upload({ clientId: original.id, dataUrl: webkitPng }), true);
  const firstHash = stored["screenshotHash"]!.S;
  assert.equal(
    await storeFeedbackScreenshotWithClient(
      {
        async storeBetaFeedbackScreenshot(args) {
          return { data: await upload(args) };
        },
      },
      original,
    ),
    true,
  );
  assert.equal(writes.length, 2);
  assert.equal(stored["screenshotHash"]!.S, firstHash);
  const report = await handler({
    identity: { ...identity, groups: [...identity.groups, "role:tenant_admin"] },
    info: { fieldName: "readBetaFeedbackReport" },
    arguments: { reference: stored["issueReference"]!.S },
  });
  assert.equal(report.screenshotDataUrl, normalizeScreenshotPng(webkitPng));
  assert.equal(report.text, original.text);
  await assert.rejects(
    handler({
      identity,
      info: { fieldName: "readBetaFeedbackReport" },
      arguments: { reference: report.reference },
    }),
    /Report unavailable/,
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
