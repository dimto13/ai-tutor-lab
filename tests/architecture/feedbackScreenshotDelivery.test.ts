import assert from "node:assert/strict";
import test from "node:test";
import { crc32, deflateSync } from "node:zlib";
import {
  validateScreenshot,
  storeScreenshot,
  readReport,
} from "../../amplify/functions/feedback-issue/screenshot.js";

function chunk(name: string, data: Buffer) {
  const value = Buffer.concat([Buffer.alloc(4), Buffer.from(name), data, Buffer.alloc(4)]);
  value.writeUInt32BE(data.length, 0);
  value.writeUInt32BE(crc32(value.subarray(4, -4)), value.length - 4);
  return value;
}
function png(width = 2, height = 2, filter = 0) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const pixels = Buffer.alloc(height * (width * 4 + 1));
  for (let row = 0; row < height; row++) pixels[row * (width * 4 + 1)] = filter;
  return (
    "data:image/png;base64," +
    Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk("IHDR", header),
      chunk("IDAT", deflateSync(pixels)),
      chunk("IEND", Buffer.alloc(0)),
    ]).toString("base64")
  );
}
const reference = `feedback-ref:${"a".repeat(64)}`;
const caller = { userId: "user-a", tenantId: "tenant-a" };

test("server accepts a decodable bounded PNG and rejects active, corrupt, oversized and invalid-pixel uploads", () => {
  assert.equal(validateScreenshot(png()).width, 2);
  const corrupted = Buffer.from(png().split(",")[1]!, "base64");
  corrupted[40] = corrupted[40]! ^ 1;
  for (const value of [
    "data:image/svg+xml;base64,PHN2Zy8+",
    "data:image/png;base64,invalid",
    png(1281, 1),
    png(2, 2, 5),
    "data:image/png;base64," + "a".repeat(256004),
    "data:image/png;base64," + corrupted.toString("base64"),
  ]) {
    assert.throws(() => validateScreenshot(value));
  }
});

test("attachment retry is immutable/idempotent and conditioned on the live authenticated inbox record", async () => {
  const commands: Array<{ input: Record<string, unknown> }> = [];
  let savedHash: string | null = null;
  const send = async (command: { input: Record<string, unknown> }) => {
    const values = command.input["ExpressionAttributeValues"] as Record<string, { S?: string }>;
    if (savedHash && savedHash !== values[":hash"]!.S) throw new Error("ConditionalCheckFailed");
    savedHash = values[":hash"]!.S!;
    commands.push(command);
    return {};
  };
  const options = {
    send,
    table: "inbox",
    key: { id: { S: "owned-record" } },
    caller,
    marker: reference,
    now: 1000,
  };
  assert.equal(await storeScreenshot(options, png()), true);
  assert.equal(await storeScreenshot(options, png()), true);
  await assert.rejects(storeScreenshot(options, png(3, 2)), /ConditionalCheckFailed/);
  assert.match(
    String(commands[0]!.input["ConditionExpression"]),
    /userId = :user AND tenantId = :tenant AND expiresAtEpochSeconds > :now/,
  );
  assert.match(
    String(commands[0]!.input["ConditionExpression"]),
    /attribute_not_exists\(issueState\) OR screenshotHash = :hash/,
  );
});

test("protected lookup denies learners, other tenants, expired/missing/ambiguous records and exposes the same stored image to authorized triage", async () => {
  const record = {
    issueReference: { S: reference },
    tenantId: { S: "tenant-a" },
    expiresAtEpochSeconds: { N: "9999999999" },
    text: { S: "private text" },
    scenarioId: { S: "vscode-basics.guided" },
    mode: { S: "guided" },
    screenshotPng: { S: validateScreenshot(png()).encoded },
  };
  let rows = [record];
  let reads = 0;
  const send = async () => {
    reads++;
    return { Items: rows };
  };
  const options = { send, table: "inbox", caller, groups: ["role:tenant_admin"], now: 1000 };
  await assert.rejects(
    readReport({ ...options, groups: ["role:learner"] }, reference),
    /unavailable/,
  );
  assert.equal(reads, 0);
  await assert.rejects(
    readReport({ ...options, caller: { ...caller, tenantId: "other" } }, reference),
    /unavailable/,
  );
  const result = await readReport(options, reference);
  assert.equal(result.reference, reference);
  assert.equal(result.screenshotDataUrl, png());
  assert.equal(result.text, "private text");
  assert.equal(
    (
      await readReport(
        { ...options, caller: { ...caller, tenantId: "other" }, groups: ["role:owner"] },
        reference,
      )
    ).reference,
    reference,
  );
  await assert.rejects(readReport({ ...options, now: 9999999999000 }, reference), /unavailable/);
  rows = [];
  await assert.rejects(readReport(options, reference), /unavailable/);
  rows = [record, record];
  await assert.rejects(readReport(options, reference), /unavailable/);
});
