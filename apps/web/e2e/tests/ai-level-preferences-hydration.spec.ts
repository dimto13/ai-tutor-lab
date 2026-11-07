import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";

const fixture = "/e2e/fixtures/ai-level-preferences-hydration.html";
const fixtureHtml = fileURLToPath(
  new URL("../fixtures/ai-level-preferences-hydration.html", import.meta.url),
);

async function visitFixture(
  page: Page,
  mode: "deferred" | "ready" | "absent",
  profileMode: "ready" | "deferred" = "ready",
) {
  // TanStack Start handles unknown HTML paths as 404; serve only this isolated
  // test HTML via Playwright while Vite still transforms the real TSX module.
  await page.route(/\/e2e\/fixtures\/ai-level-preferences-hydration\.html(?:\?.*)?$/, (route) =>
    route.fulfill({ path: fixtureHtml, contentType: "text/html" }),
  );
  await page.goto(`${fixture}?mode=${mode}&profileMode=${profileMode}`);
}

async function openSettings(page: Page) {
  await page.getByTestId("account-menu-trigger").click();
  const menu = page.getByTestId("account-menu-popover");
  await expect(menu).toBeVisible();
  await menu.getByRole("button", { name: "Einstellungen" }).click();
  await expect(page.getByRole("dialog", { name: "Einstellungen" })).toBeVisible();
}

function level(page: Page, value: "beginner" | "advanced") {
  return page
    .getByRole("dialog", { name: "Einstellungen" })
    .locator(`input[name="self-assessed-ai-level"][value="${value}"]`);
}

test("saved KI level hydrates an already-open real AccountMenu dialog", async ({ page }) => {
  await visitFixture(page, "deferred");
  await expect(page.getByTestId("preferences-status")).toHaveText("loading");
  await openSettings(page);
  await expect(level(page, "advanced")).not.toBeChecked();

  // Test-only fixture signal; dispatch avoids the modal backdrop without changing the UI.
  await page.getByTestId("resolve-advanced").dispatchEvent("click");
  await expect(page.getByTestId("preferences-status")).toHaveText("ready");
  await expect(level(page, "advanced")).toBeChecked();
});

test("already loaded saved level is selected on first dialog open", async ({ page }) => {
  await visitFixture(page, "ready");
  await expect(page.getByTestId("preferences-status")).toHaveText("ready");
  await openSettings(page);
  await expect(level(page, "advanced")).toBeChecked();
});

test("a user's deliberate radio selection is not overwritten by delayed hydration", async ({
  page,
}) => {
  await visitFixture(page, "deferred");
  await expect(page.getByTestId("preferences-status")).toHaveText("loading");
  await openSettings(page);
  await level(page, "beginner").check();
  await expect(level(page, "beginner")).toBeChecked();
  await page.getByTestId("resolve-advanced").dispatchEvent("click");
  await expect(page.getByTestId("preferences-status")).toHaveText("ready");
  await expect(level(page, "beginner")).toBeChecked();
});

test("a rejected load is an error, not an absent preference", async ({ page }) => {
  await visitFixture(page, "deferred");
  await expect(page.getByTestId("preferences-status")).toHaveText("loading");
  await page.getByTestId("reject-load").click();
  await expect(page.getByTestId("preferences-status")).toHaveText("error");
  await expect(page.getByTestId("preferences-error")).not.toHaveText("none");

  await visitFixture(page, "absent");
  await expect(page.getByTestId("preferences-status")).toHaveText("ready");
  await expect(page.getByTestId("preferences-error")).toHaveText("none");
});

test("saved profile name hydrates an already-open settings dialog", async ({ page }) => {
  await visitFixture(page, "ready", "deferred");
  await expect(page.getByTestId("profile-status")).toHaveText("loading");
  await openSettings(page);
  const name = page
    .getByRole("dialog", { name: "Einstellungen" })
    .getByRole("textbox", { name: "Name" });
  await expect(name).toHaveValue("Hydration Fixture");

  // The actual server result arrives *after* opening the real AccountMenu dialog.
  await page.getByTestId("resolve-profile").dispatchEvent("click");
  await expect(page.getByTestId("profile-status")).toHaveText("ready");
  await expect(name).toHaveValue("Cloud-saved profile name");
});

test("a deliberately edited profile name is preserved after late profile hydration", async ({
  page,
}) => {
  await visitFixture(page, "ready", "deferred");
  await expect(page.getByTestId("profile-status")).toHaveText("loading");
  await openSettings(page);
  const name = page
    .getByRole("dialog", { name: "Einstellungen" })
    .getByRole("textbox", { name: "Name" });
  await name.fill("My deliberately edited name");

  await page.getByTestId("resolve-profile").dispatchEvent("click");
  await expect(page.getByTestId("profile-status")).toHaveText("ready");
  await expect(name).toHaveValue("My deliberately edited name");
});
