import type { Page } from "@playwright/test";

export function artifactVerificationAction(page: Page) {
  // The visible label changes to "Geprüft" after verification; the action stays repeatable.
  return page.locator('button[data-highlight="artifact.preview.verify"]');
}
