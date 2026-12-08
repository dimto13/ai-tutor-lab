import { expect, type Page } from "@playwright/test";

export async function correctCopilotInlineSuggestion(page: Page): Promise<void> {
  const editor = page.getByRole("textbox", { name: "Editor-Inhalt" });
  const suggestion = page.locator('[data-highlight="copilot.inline.suggestion"]');
  const subtraction = suggestion.filter({ hasText: "return a - b" });
  const addition = suggestion.filter({ hasText: "return a + b" });

  async function sendCorrection(): Promise<void> {
    const prompt = page.getByRole("textbox", { name: "Copilot-Prompt" });
    await prompt.fill("Korrigiere den Vorschlag bitte auf Addition mit a + b.");
    await prompt.press("Enter");
  }

  // A resumed step may already have rejected the wrong suggestion. If it is still rendering,
  // the correction only takes effect after the wrong suggestion has been dismissed.
  const knownSuggestion = subtraction.or(addition);
  if (!(await knownSuggestion.isVisible())) await sendCorrection();
  await expect(knownSuggestion).toBeVisible();
  if (await subtraction.isVisible()) {
    await editor.press("Escape");
    await expect(subtraction).toHaveCount(0);
    await sendCorrection();
  }
  await expect(addition).toBeVisible();
  await editor.press("Tab");
  await expect(editor).toHaveValue("def add(a, b):\n    return a + b\n");
}
