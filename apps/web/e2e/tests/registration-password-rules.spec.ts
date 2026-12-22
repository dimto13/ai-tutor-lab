import { expect, test } from "../fixtures/browser-error-guard";
import { signOutFromAccountMenu } from "../helpers/account-settings";

test("registration names the missing password rules before submitting (#648)", async ({ page }) => {
  await page.goto("/");
  await signOutFromAccountMenu(page);
  await page.getByRole("link", { name: "Anmelden" }).click();
  await page.getByRole("button", { name: "Registrieren" }).click();

  const password = page.getByLabel("Passwort", { exact: true });
  const confirmation = page.getByLabel("Passwort wiederholen");
  const submit = page.getByRole("button", { name: "Lernkonto registrieren" });

  await page.getByLabel("E-Mail").fill("new-learner@example.invalid");
  await expect(page.getByText("Das Passwort braucht:")).toBeVisible();

  await password.fill("Lernen2026");
  await confirmation.fill("Lernen2026");
  await submit.click();
  await expect(page.getByRole("alert")).toContainText("Es fehlt: ein Sonderzeichen");

  await password.fill("Lernen-2026");
  await confirmation.fill("Lernen-2026");
  await submit.click();
  await expect(page.getByRole("status")).toContainText("Registrierung abgeschlossen");
});
