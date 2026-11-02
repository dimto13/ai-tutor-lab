import { createHash } from "node:crypto";
import { crc32, inflateSync } from "node:zlib";
import { QueryCommand, UpdateItemCommand } from "@aws-sdk/client-dynamodb";

const MAX_BYTES = 192_000;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const PREFIX = "data:image/png;base64,";

/** Validate bounded RGB/RGBA PNGs, then discard optional metadata before storage. */
export function validateScreenshot(dataUrl) {
  if (typeof dataUrl !== "string" || !dataUrl.startsWith(PREFIX) || dataUrl.length > 256_022)
    throw new Error("Invalid screenshot");
  const encoded = dataUrl.slice(PREFIX.length);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error("Invalid screenshot");
  const png = Buffer.from(encoded, "base64");
  if (
    png.length > MAX_BYTES ||
    png.length < 45 ||
    png.toString("base64") !== encoded ||
    !png.subarray(0, 8).equals(PNG_SIGNATURE)
  )
    throw new Error("Invalid screenshot");
  let offset = 8;
  let width = 0;
  let height = 0;
  let channels = 0;
  let ended = false;
  const compressed = [];
  const retained = [PNG_SIGNATURE];
  let removedMetadata = false;
  while (offset + 12 <= png.length) {
    const length = png.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > png.length) throw new Error("Invalid screenshot");
    const name = png.toString("latin1", offset + 4, offset + 8);
    if (crc32(png.subarray(offset + 4, end - 4)) !== png.readUInt32BE(end - 4))
      throw new Error("Invalid screenshot");
    let retain = true;
    if (offset === 8) {
      if (name !== "IHDR" || length !== 13) throw new Error("Invalid screenshot");
      width = png.readUInt32BE(offset + 8);
      height = png.readUInt32BE(offset + 12);
      const colorType = png[offset + 17];
      if (
        width < 1 ||
        height < 1 ||
        width > 1280 ||
        height > 900 ||
        png[offset + 16] !== 8 ||
        ![2, 6].includes(colorType) ||
        png[offset + 18] !== 0 ||
        png[offset + 19] !== 0 ||
        png[offset + 20] !== 0
      )
        throw new Error("Invalid screenshot");
      channels = colorType === 6 ? 4 : 3;
    } else if (name === "IDAT") compressed.push(png.subarray(offset + 8, end - 4));
    else if (name === "IEND") {
      if (length !== 0 || end !== png.length) throw new Error("Invalid screenshot");
      ended = true;
    } else if (!["sRGB", "gAMA", "cHRM", "pHYs"].includes(name)) {
      // Older Safari tabs send sBIT and other optional metadata unchanged.
      // Check even discarded chunks' CRCs; never discard an unknown critical chunk.
      if (!/^[a-z][A-Za-z]{3}$/.test(name)) throw new Error("Invalid screenshot");
      retain = false;
      removedMetadata = true;
    }
    if (retain) retained.push(png.subarray(offset, end));
    offset = end;
  }
  if (!ended || offset !== png.length || compressed.length === 0)
    throw new Error("Invalid screenshot");
  const stride = width * channels + 1;
  const pixels = inflateSync(Buffer.concat(compressed), { maxOutputLength: stride * height });
  if (pixels.length !== stride * height) throw new Error("Invalid screenshot");
  for (let row = 0; row < height; row++) {
    if (pixels[row * stride] > 4) throw new Error("Invalid screenshot");
  }
  // No embedded text/profiles reach the inbox. Already accepted images retain
  // their exact bytes/hash; raw Safari and browser-normalized retries agree.
  const image = removedMetadata ? Buffer.concat(retained) : png;
  return {
    encoded: image.toString("base64"),
    width,
    height,
    hash: createHash("sha256").update(image).digest("hex"),
  };
}

export async function storeScreenshot({ send, table, key, caller, marker, now }, dataUrl) {
  const image = validateScreenshot(dataUrl);
  await send(
    new UpdateItemCommand({
      TableName: table,
      Key: key,
      UpdateExpression:
        "SET screenshotPng = :png, screenshotHash = :hash, screenshotWidth = :width, screenshotHeight = :height, issueReference = :reference",
      ConditionExpression:
        "attribute_exists(id) AND userId = :user AND tenantId = :tenant AND expiresAtEpochSeconds > :now AND (attribute_not_exists(screenshotHash) OR screenshotHash = :hash) AND (attribute_not_exists(issueState) OR screenshotHash = :hash)",
      ExpressionAttributeValues: {
        ":png": { S: image.encoded },
        ":hash": { S: image.hash },
        ":width": { N: String(image.width) },
        ":height": { N: String(image.height) },
        ":user": { S: caller.userId },
        ":tenant": { S: caller.tenantId },
        ":now": { N: String(Math.floor(now / 1000)) },
        ":reference": { S: marker },
      },
    }),
  );
  return true;
}

export async function readReport({ send, table, caller, groups, now }, reference) {
  const owner = groups.includes("role:owner");
  if (
    (!owner && !groups.includes("role:tenant_admin")) ||
    typeof reference !== "string" ||
    !/^feedback-ref:[a-f0-9]{64}$/.test(reference)
  )
    throw new Error("Report unavailable");
  const result = await send(
    new QueryCommand({
      TableName: table,
      IndexName: "betaFeedbackByReference",
      KeyConditionExpression: "issueReference = :reference",
      ExpressionAttributeValues: { ":reference": { S: reference } },
      Limit: 2,
    }),
  );
  const rows = result.Items ?? [];
  const record = rows[0];
  if (
    rows.length !== 1 ||
    record.issueReference?.S !== reference ||
    (!owner && record.tenantId?.S !== caller.tenantId) ||
    Number(record.expiresAtEpochSeconds?.N ?? 0) <= now / 1000
  )
    throw new Error("Report unavailable");
  return {
    reference,
    text: record.text?.S ?? "",
    scenarioId: record.scenarioId?.S ?? "",
    mode: record.mode?.S ?? "",
    screenshotDataUrl: record.screenshotPng?.S ? PREFIX + record.screenshotPng.S : null,
  };
}
