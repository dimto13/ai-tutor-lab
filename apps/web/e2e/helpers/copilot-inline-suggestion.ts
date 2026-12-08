import { expect, type Page } from "@playwright/test";

export async function correctCopilotInlineSuggestion(page: Page): Promise<void> {
  const editor = page.getByRole("textbox", { name: "Editor-Inhalt" });
  const suggestion = page.locator('[data-highlight="copilot.inline.suggestion"]');
  const subtraction = suggestion.filter({ hasText: "return a - b" });
  const addition = suggestion.filter({ hasText: "return a + b" });

  if (await subtraction.isVisible()) {
    await editor.press("Escape");
    await expect(subtraction).toHaveCount(0);
  }
  if (!(await addition.isVisible())) {
    const prompt = page.getByRole("textbox", { name: "Copilot-Prompt" });
    await prompt.fill("Korrigiere den Vorschlag bitte auf Addition mit a + b.");
    await prompt.press("Enter");
  }
  await expect(addition).toBeVisible();
  await editor.press("Tab");
  await expect(editor).toHaveValue("def add(a, b):\n    return a + b\n");
}
