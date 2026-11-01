import type { FeedbackScreenshotAttachment } from "@/lib/feedbackStore";
import { normalizeScreenshotPng } from "./feedbackPng";

const MAX_CAPTURE_WIDTH = 1280;
const MAX_CAPTURE_HEIGHT = 900;
const CAPTURE_STYLE_PROPERTIES = [
  "display",
  "position",
  "top",
  "right",
  "bottom",
  "left",
  "z-index",
  "transform",
  "transform-origin",
  "box-sizing",
  "width",
  "height",
  "min-width",
  "min-height",
  "max-width",
  "max-height",
  "margin",
  "padding",
  "gap",
  "flex",
  "flex-direction",
  "flex-wrap",
  "flex-grow",
  "flex-shrink",
  "flex-basis",
  "order",
  "align-self",
  "justify-self",
  "align-items",
  "align-content",
  "justify-content",
  "grid-template-columns",
  "grid-template-rows",
  "grid-auto-flow",
  "grid-column",
  "grid-row",
  "overflow",
  "overflow-x",
  "overflow-y",
  "background-color",
  "color",
  "border",
  "border-radius",
  "box-shadow",
  "opacity",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "line-height",
  "letter-spacing",
  "text-align",
  "text-decoration",
  "text-transform",
  "text-overflow",
  "visibility",
  "vertical-align",
  "white-space",
  "word-break",
  "overflow-wrap",
] as const;

function inlineComputedStyles(source: Element, clone: Element): void {
  if (!(source instanceof HTMLElement || source instanceof SVGElement)) return;
  if (!(clone instanceof HTMLElement || clone instanceof SVGElement)) return;

  const computed = window.getComputedStyle(source);
  for (const property of CAPTURE_STYLE_PROPERTIES) {
    const value = computed.getPropertyValue(property);
    if (value) clone.style.setProperty(property, value);
  }
}

function createStyledClone(source: HTMLElement): HTMLElement {
  const clone = source.cloneNode(true) as HTMLElement;
  const sourceElements = [source, ...source.querySelectorAll("*")];
  const cloneElements = [clone, ...clone.querySelectorAll("*")];

  for (let index = 0; index < sourceElements.length; index += 1) {
    const sourceElement = sourceElements[index];
    const cloneElement = cloneElements[index];
    if (!sourceElement || !cloneElement) continue;
    cloneElement.removeAttribute("style");
    inlineComputedStyles(sourceElement, cloneElement);
  }

  // Detached DOM clones lose scroll offsets. Translate their content layer so the PNG
  // shows the visible part of each scrolled panel, rather than its offscreen beginning.
  for (let index = 0; index < sourceElements.length; index += 1) {
    const original = sourceElements[index];
    const copy = cloneElements[index];
    if (
      !(original instanceof HTMLElement) ||
      !(copy instanceof HTMLElement) ||
      (!original.scrollTop && !original.scrollLeft) ||
      ["INPUT", "TEXTAREA"].includes(original.tagName)
    )
      continue;
    const layer = document.createElement("div");
    for (const property of [
      "display",
      "flex-direction",
      "flex-wrap",
      "gap",
      "align-items",
      "justify-content",
      "grid-template-columns",
      "grid-template-rows",
      "grid-auto-flow",
    ]) {
      layer.style.setProperty(property, copy.style.getPropertyValue(property));
    }
    layer.style.width = `${original.scrollWidth}px`;
    layer.style.minHeight = `${original.scrollHeight}px`;
    layer.style.transform = `translate(${-original.scrollLeft}px, ${-original.scrollTop}px)`;
    layer.append(...copy.childNodes);
    copy.append(layer);
    copy.style.display = "block";
    copy.style.overflow = "hidden";
  }

  return clone;
}

function sanitizeCaptureClone(root: HTMLElement): void {
  root
    .querySelectorAll("script,style,link,iframe,object,embed,canvas,video,audio,source")
    .forEach((element) => element.remove());
  root.querySelectorAll("*").forEach((element) => {
    for (const attribute of [...element.attributes]) {
      if (
        attribute.name.startsWith("on") ||
        ["href", "xlink:href", "src", "srcset"].includes(attribute.name)
      )
        element.removeAttribute(attribute.name);
    }
  });
  root.querySelectorAll<HTMLElement>('[data-feedback-capture-ui="true"]').forEach((element) => {
    element.remove();
  });

  root
    .querySelectorAll<HTMLElement>('[data-feedback-redact="true"],[data-platform-ui="tutor-chat"]')
    .forEach((element) => {
      element.textContent = "Eingabe ausgeblendet";
    });

  root
    .querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea")
    .forEach((field) => {
      field.value = "";
      field.textContent = "";
      field.removeAttribute("value");
      field.setAttribute("placeholder", "Eingabe ausgeblendet");
    });

  root
    .querySelectorAll<HTMLElement>('[contenteditable],[role="textbox"],pre,code')
    .forEach((element) => {
      element.textContent = "Eingabe ausgeblendet";
    });

  root.querySelectorAll<HTMLImageElement>("img").forEach((image) => {
    image.removeAttribute("src");
    image.removeAttribute("srcset");
    image.setAttribute("alt", image.alt || "Bild ausgeblendet");
  });
}

function captureTarget(): HTMLElement {
  const guide = document.querySelector<HTMLElement>('[data-platform-ui="guide"]');
  if (guide?.parentElement) return guide.parentElement;

  const completion = document.querySelector<HTMLElement>('[data-platform-ui="completion"]');
  if (completion) return completion;

  throw new Error("Keine Trainingsfläche für die Aufnahme vorhanden");
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        resolve(reader.result);
      } else {
        reject(new Error("Screenshot data could not be encoded"));
      }
    };
    reader.onerror = () =>
      reject(reader.error ?? new Error("Screenshot data could not be encoded"));
    reader.readAsDataURL(blob);
  });
}

export async function captureTrainingSurfaceScreenshot(): Promise<FeedbackScreenshotAttachment> {
  const target = captureTarget();
  const bounds = target.getBoundingClientRect();
  const left = Math.max(0, bounds.left);
  const top = Math.max(0, bounds.top);
  const sourceWidth = Math.round(Math.min(window.innerWidth, bounds.right) - left);
  const sourceHeight = Math.round(Math.min(window.innerHeight, bounds.bottom) - top);
  if (sourceWidth < 1 || sourceHeight < 1) throw new Error("Trainingsfläche nicht sichtbar");
  const scale = Math.min(1, MAX_CAPTURE_WIDTH / sourceWidth, MAX_CAPTURE_HEIGHT / sourceHeight);
  const width = Math.max(1, Math.round(sourceWidth * scale));
  const height = Math.max(1, Math.round(sourceHeight * scale));

  const clone = createStyledClone(target);
  sanitizeCaptureClone(clone);
  clone.style.width = `${bounds.width}px`;
  clone.style.height = `${bounds.height}px`;
  clone.style.margin = "0";
  clone.style.position = "relative";
  clone.style.left = "0";
  clone.style.top = "0";
  clone.style.transform = `translate(${bounds.left - left}px, ${bounds.top - top}px)`;
  clone.style.overflow = "hidden";

  const serialized = new XMLSerializer().serializeToString(clone);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${sourceWidth} ${sourceHeight}"><foreignObject x="0" y="0" width="${sourceWidth}" height="${sourceHeight}"><div xmlns="http://www.w3.org/1999/xhtml" style="width:${sourceWidth}px;height:${sourceHeight}px;overflow:hidden">${serialized}</div></foreignObject></svg>`;
  const source = await blobToDataUrl(new Blob([svg], { type: "image/svg+xml" }));
  const image = new Image();
  image.src = source;
  await image.decode();
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Bildaufnahme nicht verfügbar");
  let outputWidth = width;
  let outputHeight = height;
  let dataUrl = "";
  for (let attempt = 0; attempt < 6; attempt++) {
    canvas.width = outputWidth;
    canvas.height = outputHeight;
    context.drawImage(image, 0, 0, outputWidth, outputHeight);
    dataUrl = canvas.toDataURL("image/png");
    if (dataUrl.length <= 256_022) break;
    outputWidth = Math.max(1, Math.floor(outputWidth * 0.75));
    outputHeight = Math.max(1, Math.floor(outputHeight * 0.75));
  }
  if (!dataUrl.startsWith("data:image/png;base64,") || dataUrl.length > 256_022)
    throw new Error("Screenshot ist zu groß");

  return {
    kind: "screenshot",
    mediaType: "image/png",
    dataUrl: normalizeScreenshotPng(dataUrl),
    width: canvas.width,
    height: canvas.height,
    capturedArea: "training-surface",
  };
}
