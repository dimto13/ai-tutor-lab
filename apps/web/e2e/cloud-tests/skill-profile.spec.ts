import { expect, test, type Locator, type Page } from "@playwright/test";
import { expectSignedIn } from "../helpers/sign-in";
import {
  formatEvidence,
  isBadRequest,
  isFailedOperation,
  observeRequests,
  type RequestEvidence,
  type RequestObserver,
} from "../helpers/request-evidence";

// #633: On the released app the competency profile failed to load on the dashboard and in the
// guided completion, and opening copilot-basics.guided produced three HTTP 400 responses. Both
// views read the same server projection (listMySkillProfiles); this test requires that read to
// succeed in both and that no request answers 400. A red run names the failing requests through
// the sanitized request evidence instead of a bare UI text.

const SCENARIO_ID = "copilot-basics.guided";
const PROFILE_OPERATION = "listMySkillProfiles";

interface TestCredentials {
  email: string;
  password: string;
}

function requireEnvironmentValue(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is required for authenticated cloud acceptance.`);
  }
  return name.endsWith("_PASSWORD") ? value : value.trim();
}

function credentials(prefix: string): TestCredentials {
  return {
    email: requireEnvironmentValue(`${prefix}_EMAIL`),
    password: requireEnvironmentValue(`${prefix}_PASSWORD`),
  };
}

async function signIn(page: Page, account: TestCredentials): Promise<void> {
  await page.goto("/anmelden");
  await page.getByLabel("E-Mail").fill(account.email);
  await page.getByLabel("Passwort").fill(account.password);
  await page.getByRole("button", { name: "Anmelden", exact: true }).click();
  await expectSignedIn(page);
  await expect(page.getByRole("heading", { name: "Meine Trainings" })).toBeVisible();
}

function appOrigin(baseURL: string | undefined): string {
  expect(baseURL, "the cloud config sets baseURL").toBeTruthy();
  return new URL(baseURL!).origin;
}

function profileReads(
  evidence: readonly RequestEvidence[],
  phases: readonly string[],
): RequestEvidence[] {
  return evidence.filter(
    (entry) =>
      phases.includes(entry.phase) &&
      entry.endpoint === "appsync" &&
      entry.operation === PROFILE_OPERATION,
  );
}

/** Published in the test output; the evidence holds no URLs, tokens, bodies or personal data. */
function report(evidence: readonly RequestEvidence[]): string {
  const text = formatEvidence(evidence);
  console.log(`#633 ${text}`);
  return text;
}

async function expectProfileReadsSucceeded(
  requests: RequestObserver,
  phases: readonly string[],
): Promise<RequestEvidence[]> {
  await expect
    .poll(async () => profileReads(await requests.settled(), phases).length, {
      message: `${PROFILE_OPERATION} must be requested`,
    })
    .toBeGreaterThan(0);
  const evidence = await requests.settled();
  const text = report(evidence);
  expect(profileReads(evidence, phases).filter(isFailedOperation), text).toEqual([]);
  expect(evidence.filter(isBadRequest), text).toEqual([]);
  return evidence;
}

function dashboardProfileStatus(page: Page): Locator {
  return page.getByRole("region", { name: "Dein Kompetenzprofil" }).getByRole("status");
}

test("dashboard loads the competency profile, also after reloading, without HTTP 400", async ({
  page,
  baseURL,
}) => {
  const requests = observeRequests(page, appOrigin(baseURL));
  requests.setPhase("dashboard");
  await signIn(page, credentials("CLOUD_TEST"));

  const status = dashboardProfileStatus(page);
  await expect(status).not.toHaveText("Kompetenzprofil wird geladen …");
  await expectProfileReadsSucceeded(requests, ["dashboard"]);
  await expect(status).toHaveText("Serverseitig berechnet");

  requests.setPhase("dashboard-reload");
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "Meine Trainings" })).toBeVisible();
  await expect(status).not.toHaveText("Kompetenzprofil wird geladen …");
  await expectProfileReadsSucceeded(requests, ["dashboard-reload"]);
  await expect(status).toHaveText("Serverseitig berechnet");
});

async function clickButton(page: Page, name: string): Promise<void> {
  await page.getByRole("button", { name, exact: true }).click();
}

async function ensureCopilotChatOpen(page: Page): Promise<void> {
  if (!(await page.locator('[data-highlight="copilot.chat"]').isVisible())) {
    await clickButton(page, "Copilot");
  }
}

function copilotPrompt(page: Page): Locator {
  return page.getByRole("textbox", { name: "Copilot-Prompt" });
}

async function sendPrompt(page: Page, text: string): Promise<void> {
  await copilotPrompt(page).fill(text);
  await copilotPrompt(page).press("Enter");
}

/** The same user actions as the local copilot-basics journey, keyed by step for a resumed run. */
const copilotGuidedSteps: readonly { title: string; perform(page: Page): Promise<void> }[] = [
  {
    title: "Code und Programmierung einordnen",
    perform: (page) => clickButton(page, "Grundbegriff verstanden"),
  },
  {
    title: "Python als Beispielsprache verstehen",
    perform: (page) => clickButton(page, "Grundbegriff verstanden"),
  },
  {
    title: "Workspace und Repository unterscheiden",
    perform: (page) => clickButton(page, "Grundbegriff verstanden"),
  },
  { title: "Copilot Chat öffnen", perform: (page) => clickButton(page, "Copilot") },
  {
    title: "Training-Session und Copilot-Unterhaltung unterscheiden",
    perform: (page) => clickButton(page, "Konzept verstanden"),
  },
  {
    title: "Neue Copilot-Unterhaltung beginnen",
    perform: async (page) => {
      await ensureCopilotChatOpen(page);
      await clickButton(page, "Neue Copilot-Unterhaltung");
    },
  },
  {
    title: "Dateikontext bewusst hinzufügen",
    perform: async (page) => {
      await ensureCopilotChatOpen(page);
      await clickButton(page, "Kontext hinzufügen");
      await clickButton(page, "Datei anhängen: calculator.py");
      await expect(page.locator('[data-highlight="copilot.chat.contextAttachment"]')).toContainText(
        "calculator.py",
      );
      await sendPrompt(page, "Was macht die aktuell geöffnete Datei?");
    },
  },
  {
    title: "Plan-Modus auswählen",
    perform: async (page) => {
      await ensureCopilotChatOpen(page);
      await page.getByLabel("Modus").selectOption("plan");
    },
  },
  {
    title: "Ask, Plan und Agent einordnen",
    perform: (page) => clickButton(page, "Konzept verstanden"),
  },
  {
    title: "Ein Modell bewusst auswählen",
    perform: async (page) => {
      await ensureCopilotChatOpen(page);
      await page.getByLabel("Modell").selectOption("gpt-5.3-codex");
    },
  },
  {
    title: "Auto-Auswahl verwenden",
    perform: async (page) => {
      await ensureCopilotChatOpen(page);
      await page.getByLabel("Modell").selectOption("auto");
    },
  },
  {
    title: "Unpassenden Vorschlag im Editor erkennen und korrigieren",
    perform: async (page) => {
      await ensureCopilotChatOpen(page);
      const suggestion = page.locator('[data-highlight="copilot.inline.suggestion"]');
      const editor = page.getByRole("textbox", { name: "Editor-Inhalt" });
      await expect(suggestion).toContainText("return a - b");
      await editor.focus();
      await editor.press("Escape");
      await expect(suggestion).toHaveCount(0);
      await sendPrompt(page, "Korrigiere den Vorschlag bitte auf Addition mit a + b.");
      await expect(suggestion).toContainText("return a + b");
      await editor.focus();
      await editor.press("Tab");
    },
  },
  {
    title: "MCP als Erweiterungskonzept verstehen",
    perform: (page) => clickButton(page, "Konzept verstanden"),
  },
  {
    title: "Agent Skills einordnen",
    perform: (page) => clickButton(page, "Konzept verstanden"),
  },
];

/**
 * The acceptance account keeps its server state between runs, so the training may open on a step
 * in the middle or on the restored completion. Both are states the product restores on purpose;
 * the run continues from them the way a learner would.
 */
async function reachCompletion(page: Page): Promise<void> {
  const completed = page.getByRole("heading", { name: "Training abgeschlossen" });
  const currentStep = page.locator("#guided-current-step-title");
  for (let remaining = copilotGuidedSteps.length; remaining > 0; remaining -= 1) {
    if (await completed.isVisible()) break;
    const title = ((await currentStep.textContent()) ?? "").trim();
    const step = copilotGuidedSteps.find((candidate) => title.endsWith(candidate.title));
    expect(step, `unexpected guided step "${title}"`).toBeTruthy();
    await step!.perform(page);
    const next = copilotGuidedSteps[copilotGuidedSteps.indexOf(step!) + 1];
    await expect(next ? currentStep : completed).toContainText(
      next ? next.title : "Training abgeschlossen",
    );
  }
  await expect(completed).toBeVisible();
  await expect(page.locator('[data-completion-save-failure="true"]')).toHaveCount(0);
}

test(`${SCENARIO_ID} opens without HTTP 400 and its completion loads the competency profile`, async ({
  page,
  baseURL,
}) => {
  test.setTimeout(180_000);
  const requests = observeRequests(page, appOrigin(baseURL));
  requests.setPhase("sign-in");
  await signIn(page, credentials("CLOUD_TEST"));

  requests.setPhase("training-open");
  await page.goto(`/training/${SCENARIO_ID}`);
  await expect(page.getByRole("status").filter({ hasText: "Training bereit" })).toContainText(
    "Training bereit",
  );
  const completed = page.getByRole("heading", { name: "Training abgeschlossen" });
  await expect(completed.or(page.locator("#guided-current-step-title")).first()).toBeVisible();
  const opened = await requests.settled();
  expect(opened.filter(isBadRequest), report(opened)).toEqual([]);

  // A restored completion has already read the profile while the training opened.
  requests.setPhase("completion");
  await reachCompletion(page);
  const completionPhases = ["training-open", "completion"];
  await expect
    .poll(async () => profileReads(await requests.settled(), completionPhases).length, {
      message: `the completion must request ${PROFILE_OPERATION}`,
    })
    .toBeGreaterThan(0);

  const profileError = page.getByText("Das aktuelle Kompetenzprofil konnte nicht geladen werden");
  if (profileReads(await requests.settled(), completionPhases).some(isFailedOperation)) {
    // A failed read must show the existing error feedback, and its retry must read again. Both
    // are recorded before the test fails, so a red run shows every read.
    await expect(profileError, report(await requests.settled())).toBeVisible({ timeout: 30_000 });
    requests.setPhase("completion-retry");
    await clickButton(page, "Kompetenzprofil erneut prüfen");
    await expect
      .poll(async () => profileReads(await requests.settled(), ["completion-retry"]).length)
      .toBeGreaterThan(0);
  }
  await expectProfileReadsSucceeded(requests, [...completionPhases, "completion-retry"]);
  await expect(page.getByText("Kompetenzprofil wird aktualisiert …")).toHaveCount(0);
  await expect(profileError).toHaveCount(0);
});
