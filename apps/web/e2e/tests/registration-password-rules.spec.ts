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

  await password.fill("LernenHeute");
  await confirmation.fill("LernenHeute");
  await submit.click();
  await expect(page.getByRole("alert")).toContainText("Es fehlt: eine Ziffer");

  await password.fill("k7RmQz2vXp9LtWd");
  await confirmation.fill("k7RmQz2vXp9LtWd");
  await submit.click();
  await expect(page.getByRole("status")).toContainText("Registrierung abgeschlossen");
});
