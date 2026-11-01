const PREFIX = "data:image/png;base64,";
const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const RETAINED_CHUNKS = new Set(["IHDR", "IDAT", "IEND", "sRGB", "gAMA", "cHRM", "pHYs"]);

/** Normalize canvas metadata across browsers; pixel data and its CRCs stay untouched. */
export function normalizeScreenshotPng(dataUrl: string): string {
  if (!dataUrl.startsWith(PREFIX) || dataUrl.length > 256_022)
    throw new Error("Invalid screenshot");
  const binary = atob(dataUrl.slice(PREFIX.length));
  if (SIGNATURE.some((value, index) => binary.charCodeAt(index) !== value))
    throw new Error("Invalid screenshot");
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  const view = new DataView(bytes.buffer);
  const chunks = [binary.slice(0, 8)];
  let offset = 8;
  let changed = false;
  let ended = false;
  while (offset + 12 <= bytes.length) {
    const end = offset + 12 + view.getUint32(offset);
    if (end > bytes.length) throw new Error("Invalid screenshot");
    const name = binary.slice(offset + 4, offset + 8);
    if (offset === 8 && name !== "IHDR") throw new Error("Invalid screenshot");
    if (RETAINED_CHUNKS.has(name)) chunks.push(binary.slice(offset, end));
    // PNG's first chunk-type letter marks optional (lowercase) metadata. Never
    // discard an unknown critical chunk or rewrite compressed pixels/checksums.
    else if (/^[a-z][A-Za-z]{3}$/.test(name)) changed = true;
    else throw new Error("Invalid screenshot");
    if (name === "IEND") {
      if (end !== bytes.length) throw new Error("Invalid screenshot");
      ended = true;
    }
    offset = end;
  }
  if (!ended || offset !== bytes.length) throw new Error("Invalid screenshot");
  // Existing accepted reports must keep their exact hash for immutable retries.
  return changed ? PREFIX + btoa(chunks.join("")) : dataUrl;
}
