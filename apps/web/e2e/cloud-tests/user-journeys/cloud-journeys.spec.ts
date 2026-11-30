import { randomUUID } from "node:crypto";
import {
  expect,
  test,
  type BrowserContext,
  type Locator,
  type Page,
  type Response,
} from "@playwright/test";
import {
  closeAccountSettings,
  openAccountSettings,
  settingsDialog,
  signOutFromAccountMenu,
} from "../../helpers/account-settings";
import { expectSignedIn } from "../../helpers/sign-in";
import {
  observeProtectedContent,
  protectedContentObservation,
  resetProtectedContentObservation,
} from "../../helpers/protected-content-observer";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required for real Cognito cloud journeys.`);
  return name.endsWith("_PASSWORD") ? value : value.trim();
}

// Register before login/reload: a negative UI assertion alone can pass before the
// other user's real authenticated server-side profile has finished loading.
function captureProfileLoad(page: Page): Promise<Response> {
  return page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      (response.request().postData() ?? "").includes("loadUserProfile"),
  );
}

async function readProfileNameFromServer(response: Response): Promise<string | null> {
  expect(response.ok(), "authenticated profile load must return HTTP success").toBe(true);
  const body = (await response.json()) as {
    data?: { loadUserProfile?: { displayName?: unknown } | null };
    errors?: unknown[];
  };
  expect(body.errors ?? []).toEqual([]);
  expect(body.data, "server must return loadUserProfile result").toHaveProperty("loadUserProfile");
  const record = body.data?.loadUserProfile;
  if (record == null) return null;
  expect(
    record.displayName === undefined ||
      record.displayName === null ||
      typeof record.displayName === "string",
    "server profile displayName must be a string or null",
  ).toBe(true);
  return typeof record.displayName === "string" ? record.displayName : null;
}

async function readTenantLabel(settings: Locator): Promise<string> {
  const label = settings.getByText("Mandant", { exact: true }).locator("..").locator("p");
  await expect(label).toHaveText(/^Mandant: .+$/);
  return (await label.innerText()).trim();
}

async function signInAs(page: Page, prefix: string): Promise<void> {
  await page.goto("/anmelden");
  await page.getByLabel("E-Mail").fill(required(`${prefix}_EMAIL`));
  await page.getByLabel("Passwort").fill(required(`${prefix}_PASSWORD`));
  await page.getByRole("button", { name: "Anmelden", exact: true }).click();
  await expectSignedIn(page);
  await expect(page.getByRole("heading", { name: "Meine Trainings" })).toBeVisible();
}

async function signIn(page: Page): Promise<void> {
  await signInAs(page, "CLOUD_TEST");
}

async function expectDenied(page: Page): Promise<void> {
  await expect(page).toHaveURL(/\/willkommen$/);
  await expect(page.getByRole("heading", { name: "Über KI reden" })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Training bereit" })).toHaveCount(0);
  await expect(page.getByTestId("account-menu-trigger")).toHaveCount(0);
}

async function prepareProblem(page: Page, marker: string): Promise<void> {
  await signIn(page);
  await page.goto("/training/vscode-basics.guided");
  await expect(page.getByRole("status").filter({ hasText: "Training bereit" })).toBeVisible();
  await page.getByRole("button", { name: "Ich habe ein Problem", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Problem melden" });
  await expect(dialog).toBeVisible();
  await dialog
    .getByPlaceholder("Beschreibe kurz das Problem oder deinen Verbesserungsvorschlag.")
    .fill(`Synthetische Cloud-Abnahme ${marker}: Meldung aus dem Tutor.`);
}

async function submitProblem(page: Page): Promise<void> {
  const dialog = page.getByRole("dialog", { name: "Problem melden" });
  await dialog.getByRole("button", { name: "Problemmeldung senden" }).click();
  await expect(dialog.getByRole("status")).toContainText("Feedback an die Beta-Inbox gesendet");
  await expect(dialog.getByRole("alert")).toHaveCount(0);
}

test("[CLOUD-1] real Cognito form login reaches authenticated dashboard", async ({ page }) => {
  await signIn(page);
  await expect(page.getByTestId("account-menu-trigger")).toBeVisible();
  await expect(page.locator('[data-dashboard-overview-ready="true"]')).toBeVisible();
});

test("[CLOUD-6] Tutor problem is explicitly submitted and confirmed through UI", async ({
  page,
}) => {
  await prepareProblem(page, `cloud-6-${randomUUID()}`);
  await submitProblem(page);
});

test("[CLOUD-7] Tutor UI problem receives an accepted server mutation response", async ({
  page,
}) => {
  await prepareProblem(page, `cloud-7-${randomUUID()}`);
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      (response.request().postData() ?? "").includes("submitBetaFeedback"),
  );
  await submitProblem(page);
  const response = await responsePromise;
  expect(response.ok(), "the authenticated AppSync mutation must return HTTP success").toBe(true);
  const body = (await response.json()) as {
    data?: { submitBetaFeedback?: { accepted?: boolean } | null };
    errors?: unknown[];
  };
  expect(body.errors ?? []).toEqual([]);
  expect(body.data?.submitBetaFeedback?.accepted).toBe(true);
});

test("[CLOUD-9] real Cognito logout denies same-document and fresh-document deep links", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const context = await browser.newContext({ baseURL: required("CLOUD_BASE_URL") });
  try {
    await observeProtectedContent(context);
    const page = await context.newPage();
    await signIn(page);
    await signOutFromAccountMenu(page);
    await expectDenied(page);

    // Same document: exercise the SPA guard without constructing a synthetic new login.
    // Reset after the legitimate authenticated page and completed logout, so any
    // protected content observed during the next SPA transition is a real failure.
    await resetProtectedContentObservation(page);
    await page.evaluate(() => {
      window.history.pushState({}, "", "/training/vscode-basics.guided");
      window.dispatchEvent(new PopStateEvent("popstate", { state: window.history.state }));
    });
    await expectDenied(page);
    const sameDocumentObserved = await protectedContentObservation(page);
    // A zero-count observer would make the no-flash assertion vacuously green.
    // The denied SPA transition must actually have been observed (#563).
    expect(sameDocumentObserved.inspectedMutations).toBeGreaterThan(0);
    expect(
      sameDocumentObserved.findings,
      "no protected content may flash during same-document signed-out navigation",
    ).toEqual([]);

    // New document in the signed-out Cognito context: the local auto-auth fixture is not used.
    await page.goto("/training/vscode-basics.guided");
    await expectDenied(page);
    const observed = await protectedContentObservation(page);
    expect(observed.inspectedMutations).toBeGreaterThan(0);
    expect(observed.findings, "no protected content may flash during fresh navigation").toEqual([]);

    const independentPage = await context.newPage();
    await independentPage.goto("/training/vscode-basics.challenge");
    await expectDenied(independentPage);
    const independentObserved = await protectedContentObservation(independentPage);
    expect(independentObserved.inspectedMutations).toBeGreaterThan(0);
    expect(independentObserved.findings).toEqual([]);
  } finally {
    await context.close();
  }
});

test("[CLOUD-10] account preference changes remain isolated across users and tenants", async ({
  browser,
}, testInfo) => {
  test.setTimeout(240_000);
  const baseURL = required("CLOUD_BASE_URL");
  // Fail before any account write if test identities are missing or reused.
  const identityPrefixes = ["CLOUD_TEST", "CLOUD_TEST_PEER", "CLOUD_TEST_OTHER_TENANT"];
  const emails = identityPrefixes.map((prefix) => required(`${prefix}_EMAIL`).toLowerCase());
  identityPrefixes.forEach((prefix) => required(`${prefix}_PASSWORD`));
  expect(emails.every(Boolean), "all synthetic account emails must be nonempty").toBe(true);
  expect(new Set(emails).size, "synthetic cloud test accounts must be distinct").toBe(
    identityPrefixes.length,
  );
  const contexts: BrowserContext[] = [];
  let primaryPage: Page | undefined;
  let originalName: string | undefined;
  let changed = false;
  let mainError: unknown;
  let cleanupError: unknown;

  try {
    const primaryContext = await browser.newContext({ baseURL });
    contexts.push(primaryContext);
    primaryPage = await primaryContext.newPage();
    const initialProfileLoad = captureProfileLoad(primaryPage);
    await signInAs(primaryPage, "CLOUD_TEST");
    const initialServerName = await readProfileNameFromServer(await initialProfileLoad);
    // This test mutates the real synthetic account: without an existing persisted name,
    // restoring a UI fallback would leave a newly-created profile behind after the test.
    if (!initialServerName || initialServerName.trim() !== initialServerName) {
      throw new Error("CLOUD-10 requires an existing normalized primary test profile for cleanup.");
    }
    originalName = initialServerName;
    const primarySettings = await openAccountSettings(primaryPage);
    const primaryTenant = await readTenantLabel(primarySettings);
    const primaryName = primarySettings.getByRole("textbox", { name: "Name" });
    await expect(
      primarySettings.getByRole("button", { name: "Speichern", exact: true }),
    ).toBeEnabled();
    await expect(primaryName).toHaveValue(originalName);
    // Validate the peer identities and tenant assignments BEFORE any profile write.
    // Failed credentials or a misconfigured test tenant leave the primary account intact.
    const peerSessions: Array<{ page: Page; serverName: string | null }> = [];
    for (const prefix of ["CLOUD_TEST_PEER", "CLOUD_TEST_OTHER_TENANT"]) {
      const context = await browser.newContext({ baseURL });
      contexts.push(context);
      const page = await context.newPage();
      const peerProfileLoad = captureProfileLoad(page);
      await signInAs(page, prefix);
      const peerServerName = await readProfileNameFromServer(await peerProfileLoad);
      const settings = await openAccountSettings(page);
      const peerTenant = await readTenantLabel(settings);
      if (prefix === "CLOUD_TEST_PEER") {
        expect(peerTenant, "peer account must belong to the primary tenant").toBe(primaryTenant);
      } else {
        expect(peerTenant, "other-tenant account must have a distinct tenant").not.toBe(
          primaryTenant,
        );
      }
      await expect(settings.getByRole("button", { name: "Speichern", exact: true })).toBeEnabled();
      const peerInput = settings.getByRole("textbox", { name: "Name" });
      if (peerServerName?.trim()) {
        await expect(peerInput).toHaveValue(peerServerName);
      }
      await closeAccountSettings(settings);
      peerSessions.push({ page, serverName: peerServerName });
    }

    const marker = `cloud-10-${randomUUID()}`;
    await primaryName.fill(marker);
    changed = true;
    await primarySettings.getByRole("button", { name: "Speichern", exact: true }).click();
    await expect(primarySettings).toBeHidden();

    // Inspect fresh authenticated server reads AFTER the primary mutation, rather
    // than accepting a cached pre-mutation peer profile as isolation evidence.
    for (const peer of peerSessions) {
      const profileLoad = captureProfileLoad(peer.page);
      await peer.page.reload();
      const afterName = await readProfileNameFromServer(await profileLoad);
      expect(afterName, "the unrelated server profile must stay unchanged").toBe(peer.serverName);
      expect(afterName, "no other account may contain the primary marker").not.toBe(marker);
      const settings = await openAccountSettings(peer.page);
      const peerInput = settings.getByRole("textbox", { name: "Name" });
      if (peer.serverName?.trim()) {
        await expect(peerInput).toHaveValue(peer.serverName);
      }
      await expect(peerInput).not.toHaveValue(marker);
      await closeAccountSettings(settings);
    }

    const reloadedProfile = captureProfileLoad(primaryPage);
    await primaryPage.reload();
    expect(await readProfileNameFromServer(await reloadedProfile)).toBe(marker);
    const persisted = await openAccountSettings(primaryPage);
    await expect(persisted.getByRole("button", { name: "Speichern", exact: true })).toBeEnabled();
    await expect(persisted.getByRole("textbox", { name: "Name" })).toHaveValue(marker);
    await closeAccountSettings(persisted);
  } catch (error) {
    mainError = error;
  } finally {
    testInfo.setTimeout(testInfo.timeout + 60_000);
    if (changed && primaryPage && originalName !== undefined) {
      try {
        // A rejected or delayed save can leave Settings open with an unsaved
        // draft. Reopening it would block cleanup before restoring the account.
        const existingSettings = settingsDialog(primaryPage);
        const settings = (await existingSettings.isVisible())
          ? existingSettings
          : await openAccountSettings(primaryPage);
        await settings.getByRole("textbox", { name: "Name" }).fill(originalName);
        await settings.getByRole("button", { name: "Speichern", exact: true }).click();
        await expect(settings).toBeHidden();
        // Closing the dialog alone is not evidence that the original server
        // profile was restored. Reload and require a fresh authenticated read.
        const restorationLoad = captureProfileLoad(primaryPage);
        await primaryPage.reload();
        expect(
          await readProfileNameFromServer(await restorationLoad),
          "CLOUD-10 must restore the original server-persisted test profile name",
        ).toBe(originalName);
      } catch (error) {
        cleanupError = error;
      }
    }
    const closeFailures: unknown[] = [];
    for (const result of await Promise.allSettled(contexts.map((context) => context.close()))) {
      if (result.status === "rejected") closeFailures.push(result.reason);
    }
    if (closeFailures.length > 0) {
      const closeError = new AggregateError(
        closeFailures,
        "CLOUD-10 could not close every authenticated browser context.",
      );
      cleanupError =
        cleanupError === undefined
          ? closeError
          : new AggregateError(
              [cleanupError, closeError],
              "CLOUD-10 failed both account restoration and browser context cleanup.",
            );
    }
  }
  if (mainError !== undefined && cleanupError !== undefined) {
    throw new AggregateError(
      [mainError, cleanupError],
      "Cloud journey and account restoration failed.",
    );
  }
  if (mainError !== undefined) throw mainError;
  if (cleanupError !== undefined) throw cleanupError;
});
