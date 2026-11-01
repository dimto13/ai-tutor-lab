import { readFile } from "node:fs/promises";
import { crc32 } from "node:zlib";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/accessibility-regression";
import { validateScreenshot } from "../../../../amplify/functions/feedback-issue/screenshot.js";

const FEEDBACK_STORAGE_KEY = "ai-training-lab:feedback:v1";

async function mockFeedbackDelivery(page: Page, failFirstScreenshot = false) {
  const ids: string[] = [];
  let uploads = 0;
  let issues = 0;
  await page.route("**/src/adapters/betaFeedbackClient.ts*", (route) =>
    route.fulfill({
      contentType: "application/javascript",
      body: `export async function submitBetaFeedback(record) {
      return (await fetch('/__feedback-test/inbox', { method:'POST', body:JSON.stringify(record) })).json();
    }
    export async function createBetaFeedbackIssue() {
      return (await fetch('/__feedback-test/issue', { method:'POST' })).json();
    }`,
    }),
  );
  await page.route("**/src/adapters/feedbackAttachmentService.ts*", (route) =>
    route.fulfill({
      contentType: "application/javascript",
      body: `export const feedbackAttachments = {
      async store(record) {
        if (!record.screenshot) return true;
        return (await (await fetch('/__feedback-test/screenshot', { method:'POST', body:JSON.stringify(record.screenshot) })).json()).confirmed;
      }
    };`,
    }),
  );
  await page.route("**/__feedback-test/inbox", (route) => {
    const id = route.request().postDataJSON().id as string;
    const duplicate = ids.includes(id);
    ids.push(id);
    return route.fulfill({ json: { ok: true, duplicate } });
  });
  await page.route("**/__feedback-test/screenshot", async (route) => {
    uploads++;
    try {
      validateScreenshot(route.request().postDataJSON().dataUrl);
    } catch {
      await route.fulfill({ json: { confirmed: false } });
      return;
    }
    await route.fulfill({ json: { confirmed: !(failFirstScreenshot && uploads === 1) } });
  });
  await page.route("**/__feedback-test/issue", (route) => {
    issues++;
    return route.fulfill({ json: { reference: `feedback-ref:${"a".repeat(64)}` } });
  });
  return { ids, uploads: () => uploads, issues: () => issues };
}

test("Automatischer Screenshot mit PNG-Zusatzdaten wird bestätigt mitgesendet", async ({
  page,
}) => {
  const background = Buffer.alloc(18);
  background.writeUInt32BE(6, 0);
  background.write("bKGD", 4);
  background.writeUInt32BE(crc32(background.subarray(4, -4)), 14);
  await page.addInitScript((chunk) => {
    const original = HTMLCanvasElement.prototype.toDataURL;
    HTMLCanvasElement.prototype.toDataURL = function (...args) {
      const value = original.apply(this, args);
      if (!value.startsWith("data:image/png;base64,")) return value;
      const bytes = atob(value.split(",")[1]!);
      return "data:image/png;base64," + btoa(bytes.slice(0, -12) + atob(chunk) + bytes.slice(-12));
    };
  }, background.toString("base64"));
  const delivery = await mockFeedbackDelivery(page);
  await page.goto("/training/vscode-basics.guided");
  await waitForTrainingReady(page);
  await page.getByRole("button", { name: "Ich habe ein Problem" }).click();
  const dialog = page.getByRole("dialog", { name: "Problem melden" });
  await expect(
    dialog.getByRole("img", { name: "Vorschau des aufgenommenen Trainings-Screenshots" }),
  ).toBeVisible();
  await dialog.getByRole("textbox").fill("Synthetischer Test der automatischen Bildzustellung");
  await dialog.getByRole("button", { name: "Problemmeldung senden" }).click();
  await expect(dialog.getByRole("status")).toContainText(
    "Automatischer Screenshot wurde mitgesendet",
  );
  await expect(dialog).toContainText(`feedback-ref:${"a".repeat(64)}`);
  expect(delivery.uploads()).toBe(1);
  expect(delivery.issues()).toBe(1);
});

test("Fehlgeschlagener Bildversand ist eindeutig und wird mit derselben Meldung wiederholt", async ({
  page,
}) => {
  const delivery = await mockFeedbackDelivery(page, true);
  await page.goto("/training/vscode-basics.guided");
  await waitForTrainingReady(page);
  await page.getByRole("button", { name: "Ich habe ein Problem" }).click();
  const dialog = page.getByRole("dialog", { name: "Problem melden" });
  await expect(
    dialog.getByRole("img", { name: "Vorschau des aufgenommenen Trainings-Screenshots" }),
  ).toBeVisible();
  await dialog.getByRole("textbox").fill("Synthetischer Test des sicheren Bild-Retry");
  await dialog.getByRole("button", { name: "Problemmeldung senden" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Der Screenshot ist noch nicht bestätigt");
  await expect(dialog.getByRole("button", { name: "Erneut senden", exact: true })).toBeVisible();
  expect(delivery.issues()).toBe(0);
  await dialog.getByRole("button", { name: "Erneut senden", exact: true }).click();
  await expect(dialog.getByRole("status")).toContainText(
    "Automatischer Screenshot wurde mitgesendet",
  );
  expect(delivery.ids).toHaveLength(2);
  expect(delivery.ids[0]).toBe(delivery.ids[1]);
  expect(delivery.uploads()).toBe(2);
  expect(delivery.issues()).toBe(1);
});

test("Bewusst entferntes Bild wird als Versand ohne Screenshot bestätigt", async ({ page }) => {
  const delivery = await mockFeedbackDelivery(page);
  await page.goto("/training/vscode-basics.guided");
  await waitForTrainingReady(page);
  await page.getByRole("button", { name: "Ich habe ein Problem" }).click();
  const dialog = page.getByRole("dialog", { name: "Problem melden" });
  await expect(
    dialog.getByRole("img", { name: "Vorschau des aufgenommenen Trainings-Screenshots" }),
  ).toBeVisible();
  await dialog.getByRole("button", { name: "Screenshot verwerfen" }).click();
  await dialog.getByRole("textbox").fill("Synthetischer Bericht ohne Bild");
  await dialog.getByRole("button", { name: "Problemmeldung senden" }).click();
  await expect(dialog.getByRole("status")).toContainText("Ohne Screenshot gesendet");
  await expect(dialog.getByRole("status")).not.toContainText("Screenshot wurde mitgesendet");
  expect(delivery.uploads()).toBe(0);
  expect(delivery.issues()).toBe(1);
});

async function readFeedbackRecords(page: Page): Promise<unknown[]> {
  return page.evaluate((storageKey) => {
    const raw = window.localStorage.getItem(storageKey);
    return raw ? (JSON.parse(raw) as unknown[]) : [];
  }, FEEDBACK_STORAGE_KEY);
}

async function waitForTrainingReady(page: Page): Promise<void> {
  await expect(page.getByRole("status").filter({ hasText: "Training bereit" })).toContainText(
    "Training bereit",
  );
}

async function expectDeliveryResult(dialog: ReturnType<Page["getByRole"]>): Promise<void> {
  await expect(
    dialog.locator('[role="status"], [role="alert"]').filter({
      hasText: /Feedback (?:an die Beta-Inbox gesendet|ist lokal gesichert)/,
    }),
  ).toBeVisible();
}

test("Tutor trennt Lernfrage und explizite Problemmeldung mit strukturiertem Kontext", async ({
  page,
  accessibility,
}) => {
  const forbiddenRequests: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (
      /(^|\.)github\.com$/i.test(url.hostname) ||
      /(^|\.)githubusercontent\.com$/i.test(url.hostname) ||
      /(^|\/)deploy(?:\/|$)/i.test(url.pathname)
    ) {
      forbiddenRequests.push(url.href);
    }
  });

  await page.goto("/training/vscode-basics.guided");
  await waitForTrainingReady(page);

  const stepHeading = page.locator("aside h2").first();
  const stepBeforeFeedback = await stepHeading.textContent();
  expect(stepBeforeFeedback).toBeTruthy();

  await page.getByRole("button", { name: "Tutor fragen" }).click();
  await page.getByPlaceholder("Frage an den Tutor…").fill("Was ist ein Workspace?");
  await page.getByRole("button", { name: "Senden" }).click();
  await expect(
    page.getByRole("paragraph").filter({ hasText: /^Was ist ein Workspace\?$/ }),
  ).toBeVisible();
  await expect.poll(async () => (await readFeedbackRecords(page)).length).toBe(0);

  await page.getByRole("button", { name: "Ich habe ein Problem" }).click();
  const dialog = page.getByRole("dialog", { name: "Problem melden" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("Lernfragen bleiben normale Tutorfragen");
  await expect(dialog).toContainText("vscode-basics.guided");
  await expect(dialog).toContainText("guided");
  await expect(dialog).toContainText("vscode-simulator");
  await expect(dialog).toContainText("Nutzer- und Mandantenzuordnung erfolgen serverseitig");
  await expect(
    dialog.getByRole("img", { name: "Vorschau des aufgenommenen Trainings-Screenshots" }),
  ).toBeVisible();

  await dialog
    .getByPlaceholder("Beschreibe kurz das Problem oder deinen Verbesserungsvorschlag.")
    .fill("Beim aktuellen Schritt ist nicht klar, warum der Workspace geöffnet werden soll.");
  await dialog.getByRole("button", { name: "Problemmeldung senden" }).click();
  await expectDeliveryResult(dialog);

  const records = (await readFeedbackRecords(page)) as Array<{
    source?: string;
    kind?: string;
    text?: string;
    screenshot?: unknown;
    context?: {
      scenarioId?: string;
      stepId?: string | null;
      mode?: string;
      runtimeAdapterId?: string | null;
      runtime?: {
        productId?: string | null;
        capabilities?: string[];
        viewportClass?: string;
        stepStatus?: string | null;
        hintsUsed?: number;
        mistakes?: number;
      } | null;
    };
  }>;

  expect(records).toHaveLength(1);
  expect(records[0]?.source).toBe("tutor");
  expect(records[0]?.kind).toBe("problem");
  expect(records[0]?.text).toContain("Workspace");
  expect(records[0]?.screenshot).toMatchObject({
    mediaType: "image/png",
    capturedArea: "training-surface",
  });
  expect(records[0]?.context?.scenarioId).toBe("vscode-basics.guided");
  expect(records[0]?.context?.stepId).toBeTruthy();
  expect(records[0]?.context?.mode).toBe("guided");
  expect(records[0]?.context?.runtimeAdapterId).toBe("vscode-simulator");
  expect(records[0]?.context?.runtime?.productId).toBeTruthy();
  expect(records[0]?.context?.runtime?.capabilities?.length).toBeGreaterThan(0);
  expect(records[0]?.context?.runtime?.stepStatus).toBeTruthy();
  expect(records[0]?.context?.runtime?.hintsUsed).toBe(0);
  expect(records[0]?.context?.runtime?.mistakes).toBe(0);

  await expect(stepHeading).toHaveText(stepBeforeFeedback!);
  expect(forbiddenRequests).toEqual([]);
  await accessibility.check("explicit tutor problem feedback confirmation");
});

test("Alltagssprachliche Problemmeldung geht mit einem Klick aus dem Chat an das Team (#147)", async ({
  page,
  accessibility,
}) => {
  await page.goto("/training/vscode-basics.guided");
  await waitForTrainingReady(page);
  // Wörtlich aus dem Owner-Pilot: früher eine Aussage ohne Antwort mit Verweis auf ein Formular.
  const report =
    "bei speichern meiner punkte pass was nicht. das Fenster ist sofort weg gewesen, sodass ich nicht meinen punktestand sehen konnte";

  await page.getByRole("button", { name: "Tutor fragen" }).click();
  await page.getByPlaceholder("Frage an den Tutor…").fill(report);
  await page.getByRole("button", { name: "Senden" }).click();

  const history = page.getByRole("region", { name: "Tutor-Verlauf" });
  await expect(history).toContainText("Fehler in der Plattform");
  await expect(history).toContainText("Kompetenzprofil");
  await expect(history).not.toContainText("Ich habe ein Problem");
  await expect.poll(async () => (await readFeedbackRecords(page)).length).toBe(0);

  const offer = page.getByTestId("tutor-feedback-offer");
  await offer.getByRole("button", { name: "Ja, an das Team senden" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(
    history.locator('p, [role="alert"]').filter({
      hasText: /Deine Meldung ist beim Team angekommen|lokal gesichert/,
    }),
  ).toBeVisible();

  const records = (await readFeedbackRecords(page)) as Array<{
    source?: string;
    kind?: string;
    text?: string;
    context?: { scenarioId?: string; stepId?: string | null; mode?: string };
  }>;
  expect(records).toHaveLength(1);
  expect(records[0]?.source).toBe("tutor");
  expect(records[0]?.kind).toBe("problem");
  expect(records[0]?.text).toBe(report);
  expect(records[0]?.context?.scenarioId).toBe("vscode-basics.guided");
  expect(records[0]?.context?.stepId).toBeTruthy();
  expect(records[0]?.context?.mode).toBe("guided");
  await accessibility.check("tutor one-click problem report");
});

test("Erkannte Problemmeldung lässt sich vor dem Senden bearbeiten (#147, #548)", async ({
  page,
}) => {
  await page.goto("/training/vscode-basics.guided");
  await waitForTrainingReady(page);
  const report =
    "Ich finde es seltsam: Nach Enter und Speichern ist die Aufgabe als nicht richtig deklariert. Das muss in der Plattform korrigiert werden.";

  await page.getByRole("button", { name: "Tutor fragen" }).click();
  await page.getByPlaceholder("Frage an den Tutor…").fill(report);
  await page.getByRole("button", { name: "Senden" }).click();

  const history = page.getByRole("region", { name: "Tutor-Verlauf" });
  await expect(history).toContainText("Fehler in der Plattform");
  await expect(history).not.toContainText("Ein Issue beschreibt");

  const offer = page.getByTestId("tutor-feedback-offer");
  await offer.getByRole("button", { name: "Vorher bearbeiten" }).click();
  const dialog = page.getByRole("dialog", { name: "Problem melden" });
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByPlaceholder("Beschreibe kurz das Problem oder deinen Verbesserungsvorschlag."),
  ).toHaveValue(report);
  await expect(dialog.getByRole("radio", { name: "Problem / Bug" })).toBeChecked();
  await dialog.getByRole("button", { name: "Problemmeldung senden" }).click();
  await expectDeliveryResult(dialog);

  const records = (await readFeedbackRecords(page)) as Array<{ kind?: string; text?: string }>;
  expect(records).toHaveLength(1);
  expect(records[0]?.kind).toBe("problem");
  expect(records[0]?.text).toBe(report);
});

test("Tutor-Angebot lässt sich ablehnen und mehrdeutige Fragen werden zurückgefragt", async ({
  page,
}) => {
  await page.goto("/training/vscode-basics.guided");
  await waitForTrainingReady(page);
  await page.getByRole("button", { name: "Tutor fragen" }).click();
  const input = page.getByPlaceholder("Frage an den Tutor…");
  const history = page.getByRole("region", { name: "Tutor-Verlauf" });

  await input.fill("Der Speichern-Button reagiert nicht");
  await page.getByRole("button", { name: "Senden" }).click();
  const offer = page.getByTestId("tutor-feedback-offer");
  await offer.getByRole("button", { name: "Nein, ich brauche Hilfe zur Aufgabe" }).click();
  await expect(offer).toHaveCount(0);
  await expect(history.getByRole("paragraph")).toHaveCount(4);

  await input.fill("Warum funktioniert mein Befehl nicht?");
  await page.getByRole("button", { name: "Senden" }).click();
  await expect(history).toContainText("Ich möchte dich richtig verstehen");
  await expect(offer.getByRole("button", { name: "Hilfe zur Aufgabe" })).toBeVisible();
  await expect(offer.getByRole("button", { name: "Als Problem melden" })).toBeVisible();

  // A new message moves on, so the open offer cannot answer the old message later.
  await input.fill("Was ist ein Workspace?");
  await page.getByRole("button", { name: "Senden" }).click();
  await expect(history).toContainText("Ein Workspace beschreibt deinen Arbeitskontext");
  await expect(offer).toHaveCount(0);
  await expect.poll(async () => (await readFeedbackRecords(page)).length).toBe(0);
});

test("Problemmeldung lässt sich abbrechen, ohne Feedback oder Training-State zu verändern", async ({
  page,
}) => {
  await page.goto("/training/vscode-basics.guided");
  await waitForTrainingReady(page);

  const stepHeading = page.locator("aside h2").first();
  const stepBeforeFeedback = await stepHeading.textContent();
  await page.getByRole("button", { name: "Ich habe ein Problem" }).click();
  const dialog = page.getByRole("dialog", { name: "Problem melden" });
  await dialog
    .getByPlaceholder("Beschreibe kurz das Problem oder deinen Verbesserungsvorschlag.")
    .fill("Diese Meldung soll verworfen werden.");
  await dialog.getByRole("button", { name: "Abbrechen", exact: true }).click();

  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await readFeedbackRecords(page)).length).toBe(0);
  await expect(stepHeading).toHaveText(stepBeforeFeedback!);
});

test("Screenshot wird vor dem Dialog als PNG vorbereitet und kann vor Versand entfernt werden", async ({
  page,
}) => {
  await page.goto("/training/vscode-basics.guided");
  await waitForTrainingReady(page);

  await page.getByRole("button", { name: "Ich habe ein Problem" }).click();
  const dialog = page.getByRole("dialog", { name: "Problem melden" });
  await dialog
    .getByPlaceholder("Beschreibe kurz das Problem oder deinen Verbesserungsvorschlag.")
    .fill("Die visuelle Zuordnung im Simulator ist unklar.");

  const preview = dialog.getByRole("img", {
    name: "Vorschau des aufgenommenen Trainings-Screenshots",
  });
  await expect(preview).toBeVisible();
  await expect.poll(async () => (await readFeedbackRecords(page)).length).toBe(0);
  await expect(preview).toHaveAttribute("src", /^data:image\/png;base64,/);
  const uploadedImage = validateScreenshot(await preview.getAttribute("src"));
  expect(uploadedImage.width).toBeGreaterThan(0);
  expect(uploadedImage.height).toBeGreaterThan(0);
  await expect(dialog).toContainText("Bereit zum Mitsenden");

  await dialog.getByRole("button", { name: "Screenshot verwerfen" }).click();
  await expect(preview).toHaveCount(0);
  await dialog.getByRole("button", { name: "Problemmeldung senden" }).click();

  const records = (await readFeedbackRecords(page)) as Array<{ screenshot?: unknown }>;
  expect(records).toHaveLength(1);
  expect(records[0]?.screenshot).toBeUndefined();
});

test("Screenshot zeigt den Zustand vor dem Dialog ohne Overlay und ohne fremde Bildschirmbereiche", async ({
  page,
}, testInfo) => {
  await page.goto("/training/vscode-basics.guided");
  await waitForTrainingReady(page);
  await page.evaluate(() => {
    const surface = document.querySelector('[data-platform-ui="guide"]')!.parentElement!;
    const marker = document.createElement("div");
    marker.style.cssText =
      "position:absolute;left:160px;top:150px;width:60px;height:60px;background-color:rgb(255,0,255);z-index:999";
    surface.append(marker);
    const scroller = document.createElement("div");
    scroller.style.cssText =
      "position:absolute;left:240px;top:150px;width:60px;height:40px;overflow:auto;z-index:999";
    const first = document.createElement("div");
    first.style.cssText = "height:100px;background-color:rgb(1,2,3)";
    const second = document.createElement("div");
    second.style.cssText = "height:100px;background-color:rgb(4,5,6)";
    scroller.append(first, second);
    surface.append(scroller);
    scroller.scrollTop = 100;
    const observer = new MutationObserver(() => {
      if (document.querySelector('[role="dialog"]')) {
        marker.style.backgroundColor = "rgb(0,255,255)";
        observer.disconnect();
      }
    });
    observer.observe(document.body, { subtree: true, childList: true });
  });
  await page.getByRole("button", { name: "Ich habe ein Problem" }).click();
  const preview = page.getByRole("img", {
    name: "Vorschau des aufgenommenen Trainings-Screenshots",
  });
  await expect(preview).toBeVisible();
  const source = await preview.getAttribute("src");
  const png = validateScreenshot(source);
  expect(png.width).toBeLessThanOrEqual(1280);
  expect(png.height).toBeLessThanOrEqual(900);
  const pixels = await preview.evaluate(async (element) => {
    const image = element as HTMLImageElement;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d")!;
    context.drawImage(image, 0, 0);
    const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let before = 0;
    let after = 0;
    let scrolled = 0;
    let hidden = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] === 255 && data[i + 1] === 0 && data[i + 2] === 255) before++;
      if (data[i] === 0 && data[i + 1] === 255 && data[i + 2] === 255) after++;
      if (data[i] === 4 && data[i + 1] === 5 && data[i + 2] === 6) scrolled++;
      if (data[i] === 1 && data[i + 1] === 2 && data[i + 2] === 3) hidden++;
    }
    return { before, after, scrolled, hidden };
  });
  expect(pixels.before).toBeGreaterThan(500);
  expect(pixels.after).toBe(0);
  expect(pixels.scrolled).toBeGreaterThan(500);
  expect(pixels.hidden).toBe(0);
  await testInfo.attach("synthetic-pre-dialog-capture", {
    body: Buffer.from(png.encoded, "base64"),
    contentType: "image/png",
  });
  await expect.poll(async () => (await readFeedbackRecords(page)).length).toBe(0);
});

test("Diagnose-Link erhält seine Meldungsreferenz über die Anmeldung und zeigt ohne Berechtigung keine Daten", async ({
  page,
}) => {
  const reference = `feedback-ref:${"a".repeat(64)}`;
  await page.goto(`/anmelden?meldungsreferenz=${encodeURIComponent(reference)}`);
  await expect(page).toHaveURL(new RegExp("/meldungen\\?referenz="));
  await expect(page.getByRole("heading", { name: "Geschützte Meldung" })).toBeVisible();
  await expect(page.getByRole("alert")).toContainText(
    "Meldung nicht verfügbar oder Zugriff nicht erlaubt",
  );
  await expect(page.getByRole("img")).toHaveCount(0);
});

test("Problem-Shortcut bleibt bei 320px per Tastatur und Reduced Motion zugänglich", async ({
  page,
  accessibility,
}) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/training/vscode-basics.guided");
  await waitForTrainingReady(page);
  await page.getByRole("button", { name: "Guide anzeigen" }).click();

  const shortcut = page.getByRole("button", { name: "Ich habe ein Problem" });
  await expect(shortcut).toBeVisible();
  await shortcut.focus();
  await expect(shortcut).toBeFocused();
  await page.keyboard.press("Enter");

  const dialog = page.getByRole("dialog", { name: "Problem melden" });
  await expect(dialog).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
    .toBe(true);
  await accessibility.check("beta feedback dialog at 320px reduced-motion");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await readFeedbackRecords(page)).length).toBe(0);
});

test("Feedback bleibt lokal exportierbar und nutzt das bestehende Feedback-Format weiter", async ({
  page,
}) => {
  await page.goto("/training/vscode-basics.guided");
  await waitForTrainingReady(page);

  await page.getByRole("button", { name: "Ich habe ein Problem" }).click();
  const dialog = page.getByRole("dialog", { name: "Problem melden" });
  await dialog
    .getByPlaceholder("Beschreibe kurz das Problem oder deinen Verbesserungsvorschlag.")
    .fill("Die Erklärung zum aktuellen Schritt könnte ein kurzes Beispiel enthalten.");
  await dialog.getByRole("button", { name: "Problemmeldung senden" }).click();
  await expectDeliveryResult(dialog);

  const downloadPromise = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "JSON exportieren (1)" }).click();
  const download = await downloadPromise;
  const downloadPath = await download.path();
  expect(downloadPath).not.toBeNull();
  const exported = JSON.parse(await readFile(downloadPath!, "utf8")) as {
    schemaVersion: number;
    feedback: Array<{
      source: string;
      kind: string;
      text: string;
      context: {
        scenarioId: string;
        stepId: string | null;
        mode: string;
        runtimeAdapterId: string | null;
        appVersion: string;
        commit: string;
        timestamp: string;
      };
    }>;
  };

  expect(exported.schemaVersion).toBe(1);
  expect(exported.feedback).toHaveLength(1);
  expect(exported.feedback[0]?.source).toBe("tutor");
  expect(exported.feedback[0]?.kind).toBe("problem");
  expect(exported.feedback[0]?.text).toContain("kurzes Beispiel");
  expect(exported.feedback[0]?.context.scenarioId).toBe("vscode-basics.guided");
  expect(exported.feedback[0]?.context.stepId).toBeTruthy();
  expect(exported.feedback[0]?.context.mode).toBe("guided");
  expect(exported.feedback[0]?.context.runtimeAdapterId).toBe("vscode-simulator");
  expect(exported.feedback[0]?.context.appVersion).toBeTruthy();
  expect(exported.feedback[0]?.context.commit).toBeTruthy();
  expect(Number.isNaN(Date.parse(exported.feedback[0]?.context.timestamp ?? ""))).toBe(false);
});

test("Abschlussansicht bietet optionales Feedback ohne den Abschlusszustand zu verlassen", async ({
  page,
}) => {
  await page.goto("/training/copilot-basics.challenge");
  await waitForTrainingReady(page);
  await page.getByRole("button", { name: "Copilot", exact: true }).click();
  await expect(page.locator('[data-highlight="copilot.inline.suggestion"]')).toContainText(
    "return a + b",
  );
  const editor = page.getByRole("textbox", { name: "Editor-Inhalt" });
  await editor.focus();
  await editor.press("Tab");

  await expect(page.getByRole("heading", { name: "Training abgeschlossen" })).toBeVisible();
  await expect(page.getByText("War dieses Training verständlich?")).toBeVisible();
  await page.getByRole("button", { name: "Feedback zum Training geben" }).click();
  const dialog = page.getByRole("dialog", { name: "Feedback geben" });
  await dialog
    .getByPlaceholder("Was war unklar, hilfreich oder sollte verbessert werden?")
    .fill("Die Challenge war verständlich.");
  await dialog.getByRole("button", { name: "Feedback senden" }).click();
  await expectDeliveryResult(dialog);
  await dialog.getByRole("button", { name: "Feedback schließen" }).click();
  await expect(page.getByRole("heading", { name: "Training abgeschlossen" })).toBeVisible();
});
