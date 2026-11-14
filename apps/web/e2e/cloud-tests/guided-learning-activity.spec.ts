import { expect, test, type Locator, type Page, type Response } from "@playwright/test";
import { expectSignedIn } from "../helpers/sign-in";
import { artifactVerificationAction } from "../helpers/artifact-verification";
import {
  activitySelector,
  completedActivityFromResponse,
  type CompletedActivity,
} from "../helpers/completed-activity";

const SCENARIO_ID = "artifact-preview-foundation.guided";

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

async function serverConfirmedScore(page: Page): Promise<number> {
  const pointsTerm = page.locator("dt").filter({ hasText: /^Punkte$/ });
  const value = pointsTerm.locator("xpath=following-sibling::dd[1]");
  await expect(value).toHaveText(/^\d+(?:[.,]\d+)?(?: · bereits gewertet)?$/);
  const text = (await value.textContent())?.trim() ?? "";
  const numericText = text.match(/^\d+(?:[.,]\d+)?/)?.[0];
  expect(numericText).toBeTruthy();
  const numeric = Number.parseFloat(numericText!.replace(",", "."));
  expect(Number.isFinite(numeric)).toBe(true);
  expect(numeric).toBeGreaterThan(0);
  return numeric;
}

const guidedSteps: readonly { title: string; action: (page: Page) => Locator }[] = [
  {
    title: "HTML-Artefakt auswählen",
    action: (page) => page.getByRole("button", { name: /Team-Übersicht/ }),
  },
  {
    title: "Vorschau und Quelltext unterscheiden",
    action: (page) => page.getByRole("button", { name: "Quelltext", exact: true }),
  },
  {
    title: "Deterministische Revision anwenden",
    // Anchored: once the revision is applied, the revision history also names it (#580).
    action: (page) => page.getByRole("button", { name: /^Freigabestatus ergänzen/ }),
  },
  {
    title: "Ergebnis aktiv verifizieren",
    action: artifactVerificationAction,
  },
];

/**
 * The acceptance account keeps its server state between runs. Since training state is really
 * persisted (#528, #545), a run finds the previous completion, or after an aborted run a session in
 * the middle. Both are states the product restores on purpose, so the run continues from them the
 * way a learner would instead of assuming a fresh start. A restored completion is restarted, which
 * also exercises the repeat path that must not award points twice.
 */
async function completeGuidedTraining(page: Page): Promise<number> {
  await page.goto("/training/artifact-preview-foundation.guided");
  await expect(page.getByRole("status").filter({ hasText: "Training bereit" })).toHaveText(
    "Training bereit",
  );
  const completed = page.getByRole("heading", { name: "Training abgeschlossen" });
  const currentStep = page.locator("#guided-current-step-title");
  await expect(completed.or(currentStep).first()).toBeVisible();
  if (await completed.isVisible()) {
    await page.getByRole("button", { name: "Training erneut starten" }).click();
    await expect(completed).toHaveCount(0);
    await expect(currentStep).toContainText(guidedSteps[0]!.title);
  }

  return finishGuidedSteps(page);
}

async function finishGuidedSteps(page: Page): Promise<number> {
  const currentStep = page.locator("#guided-current-step-title");
  const initialStepTitle = ((await currentStep.textContent()) ?? "").trim();
  const saveResponses: string[] = [];
  let currentStepNumber = 0;
  // Capture only operation type and HTTP status; never persist GraphQL bodies, credentials or
  // profile data in cloud acceptance errors. HTTP 200 is NOT a GraphQL success assertion.
  const observeSaveResponse = (response: Response): void => {
    const request = response.request();
    if (request.method() !== "POST") return;
    const payload = request.postData() ?? "";
    const operation = payload.includes("saveRuntimeSnapshot")
      ? "runtime"
      : payload.includes("saveTrainingState")
        ? "session"
        : null;
    if (operation) {
      saveResponses.push(`step${currentStepNumber}/${operation}:${response.status()}`);
    }
  };
  page.on("response", observeSaveResponse);
  try {
    try {
      for (let remaining = guidedSteps.length; remaining > 0; remaining -= 1) {
        const title = ((await currentStep.textContent()) ?? "").trim();
        const step = guidedSteps.find((candidate) => title.endsWith(candidate.title));
        expect(step, `unexpected guided step "${title}"`).toBeTruthy();
        currentStepNumber = guidedSteps.indexOf(step!) + 1;
        if (step === guidedSteps[guidedSteps.length - 1]) {
          // A restored Guided session can reach step 4 while the artifact runtime no longer
          // contains the applied revision. Verify that contract before mutating the artifact:
          // clicking "Geprüft" without the revision cannot satisfy this step's validator.
          await expect(
            page.locator('button[data-highlight="artifact.preview.applyRevision"]'),
            `Guided session/runtime revision mismatch: expected applied revision before verification (test entered at "${initialStepTitle}")`,
          ).toHaveAttribute("data-revision-applied", "true");
        }
        await step!.action(page).click();
        if (step === guidedSteps[guidedSteps.length - 1]) break;
        const next = guidedSteps[guidedSteps.indexOf(step!) + 1]!;
        await expect(currentStep).toContainText(next.title);
      }
      await expect(page.getByRole("heading", { name: "Training abgeschlossen" })).toBeVisible();
    } catch (cause) {
      // Use known scenario titles and booleans only; raw UI/response content may contain PII.
      const finalTitle = ((await currentStep.textContent().catch(() => null)) ?? "").trim();
      const finalStep = guidedSteps.findIndex((step) => finalTitle.endsWith(step.title)) + 1;
      const applied =
        (await page
          .locator('button[data-highlight="artifact.preview.applyRevision"]')
          .getAttribute("data-revision-applied")
          .catch(() => null)) === "true";
      const verified =
        (await page
          .getByRole("button", { name: "Geprüft", exact: true })
          .count()
          .catch(() => 0)) > 0;
      const saveFailureFlag =
        (await page.locator('[data-completion-save-failure="true"]').count().catch(() => 0)) > 0;
      // Limit output to a small scalar summary, with no payloads, headers or account data.
      const writes = saveResponses.slice(-12).join(",") || "none";
      throw new Error(
        `Guided completion missing: step=${finalStep || "unknown"}, revisionApplied=${applied}, artifactVerified=${verified}, completionSaveFailure=${saveFailureFlag}, writeHttpStatusesOnly=${writes}`,
        { cause },
      );
    }
  } finally {
    page.off("response", observeSaveResponse);
  }
  await expect(page.locator('[data-completion-save-failure="true"]')).toHaveCount(0);
  return serverConfirmedScore(page);
}

/** Observe the application's own authenticated read; never issue a separate GraphQL request. */
async function reloadCompletion(
  page: Page,
  completedNotBefore: number,
): Promise<CompletedActivity> {
  const loaded = page.waitForResponse((response) => {
    try {
      const body = response.request().postDataJSON() as {
        query?: string;
        variables?: { scenarioId?: string; mode?: string };
      };
      return (
        body?.query?.includes("loadTrainingState") === true &&
        body.variables?.scenarioId === SCENARIO_ID &&
        body.variables.mode === "guided"
      );
    } catch {
      return false;
    }
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  const response = await loaded;
  expect(response.ok(), "the UI completion read must succeed").toBe(true);
  const activity = completedActivityFromResponse(
    await response.json(),
    SCENARIO_ID,
    completedNotBefore,
  );
  await expect(page.getByRole("heading", { name: "Training abgeschlossen" })).toBeVisible();
  return activity;
}

async function expectPersistedActivity(
  page: Page,
  completed: CompletedActivity,
  duration: string,
): Promise<void> {
  const activity = page.getByTestId("learning-activities").locator(activitySelector(completed));
  // The owner/time index is eventually consistent. Refresh only this read until the exact
  // completed attempt appears; never accept an old row or rerun a training to obtain green.
  await expect
    .poll(
      async () => {
        await page.reload({ waitUntil: "networkidle" });
        await expect(page.getByRole("heading", { name: "Meine Trainings" })).toBeVisible();
        return activity.count();
      },
      { message: "the just-completed attempt must appear in learning activity", timeout: 10000 },
    )
    .toBe(1);
  await expect(activity).toContainText("Guided");
  await expect(activity).toContainText(duration);
}

test("[CLOUD-2] completed Guided training appears once in learning activity and survives a full reload", async ({
  page,
}) => {
  test.setTimeout(180_000);

  await signIn(page, credentials("CLOUD_TEST"));
  const observedAttemptAt = Date.now();
  let awardedPoints = await completeGuidedTraining(page);
  let completed = await reloadCompletion(page, observedAttemptAt);
  // Old attempts intentionally keep an unknown duration (#582). Complete that resumed attempt
  // once, then explicitly start one new measured attempt through the real product UI.
  if (completed.activeMs === null) {
    const legacy = completed;
    const duration = page
      .locator("dt")
      .filter({ hasText: /^Dauer$/ })
      .locator("xpath=following-sibling::dd[1]");
    await expect(duration).toHaveText("nicht erfasst");
    const freshAttemptAt = Date.now();
    await page.getByRole("button", { name: "Training erneut starten" }).click();
    await expect(page.getByRole("heading", { name: "Training abgeschlossen" })).toHaveCount(0);
    await expect(page.locator("#guided-current-step-title")).toContainText(guidedSteps[0]!.title);
    awardedPoints = await finishGuidedSteps(page);
    completed = await reloadCompletion(page, freshAttemptAt);
    expect(completed.startedAt).toBeGreaterThan(legacy.startedAt);
  }
  expect(completed.activeMs, "the measured attempt must have active learning time").not.toBeNull();
  expect(completed.activeMs!).toBeGreaterThanOrEqual(0);
  await expect(page.locator('[data-completion-save-failure="true"]')).toHaveCount(0);
  expect(await serverConfirmedScore(page)).toBe(awardedPoints);
  const durationValue = page
    .locator("dt")
    .filter({ hasText: /^Dauer$/ })
    .locator("xpath=following-sibling::dd[1]");
  await expect(durationValue).toHaveText(/^\d+ Min\.$/);
  const duration = (await durationValue.textContent())!.trim();

  await page.goto("/");
  await expectPersistedActivity(page, completed, duration);
  // The same exact attempt and duration must survive another full application reload.
  await expectPersistedActivity(page, completed, duration);
});

test("[CLOUD-3] completion and numeric server score survive a fresh authenticated context", async ({
  page,
  browser,
}) => {
  test.setTimeout(180_000);
  await signIn(page, credentials("CLOUD_TEST"));
  const awarded = await completeGuidedTraining(page);
  const freshContext = await browser.newContext({
    baseURL: requireEnvironmentValue("CLOUD_BASE_URL"),
  });
  try {
    const freshPage = await freshContext.newPage();
    await signIn(freshPage, credentials("CLOUD_TEST"));
    await freshPage.goto("/training/artifact-preview-foundation.guided");
    await expect(freshPage.getByRole("heading", { name: "Training abgeschlossen" })).toBeVisible();
    expect(await serverConfirmedScore(freshPage)).toBe(awarded);
  } finally {
    await freshContext.close();
  }
});

test("[CLOUD-4] replaying a completed Guided scenario does not award a second score", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await signIn(page, credentials("CLOUD_TEST"));
  const initial = await completeGuidedTraining(page);
  const afterReplay = await completeGuidedTraining(page);
  expect(afterReplay, "the replay must retain the original server-confirmed award").toBe(initial);
  // Equal point values alone cannot detect a duplicate award: the server could award the same
  // amount twice. Require its explicit existing-ledger disposition on the replay as well.
  const pointsValue = page
    .locator("dt")
    .filter({ hasText: /^Punkte$/ })
    .locator("xpath=following-sibling::dd[1]");
  await expect(pointsValue, "the replay must not create a second score event").toContainText(
    "bereits gewertet",
  );
  await expect(page.getByText("Diese Szenario-Version wurde bereits gewertet.")).toBeVisible();
});
