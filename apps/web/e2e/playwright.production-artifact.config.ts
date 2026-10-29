import { defineConfig, devices } from "@playwright/test";

const baseURL = process.env.PLAYWRIGHT_BASE_URL;
if (!baseURL) {
  throw new Error(
    "PLAYWRIGHT_BASE_URL is required for the production-artifact suite; this config must not start a dev server.",
  );
}

// #309: Deliberately small but beta-critical subset of the existing E2E suite.
// Keep the selection explicit here so production coverage cannot shrink silently.
// Together these existing tests cover:
// - /, /willkommen, /anmelden, /kompetenz
// - vscode-basics.explore, vscode-basics.guided, vscode-basics.challenge
// - guided reload/resume persistence
// - no protected content while an anonymous visitor is redirected (#563)
const productionArtifactTestTitles = [
  "Copilot-Kachel bietet Explore, Guided und Challenge",
  "zeigt die Eröffnungsszene und führt zu Anmeldung oder Registrierung",
  "führt von der Anmeldeseite angemeldet zurück ins Dashboard",
  "competence page lists every technology without synthesizing local skill values",
  "Explore: Oberfläche inspizieren erhöht den Fortschritt und erklärt das Konzept",
  "Guided: Explorer, Folder, Editor, Speichern und Panel laufen als Anfängerpfad",
  "Challenge: freier Klickpfad wird ausschließlich über den gespeicherten Zielzustand bewertet",
  "Reload: geführter Fortschritt und übersprungene Grundbegriffe bleiben erhalten",
  "zeigt nach dem Abmelden auf dem Weg zur Landingpage keine Plattforminhalte",
  "#574 Tutor and problem entry remain reachable in landscape-844",
  "#574 Tutor and problem entry remain reachable in landscape-932",
  "#574 Tutor and problem entry remain reachable in portrait",
  "#574 Tutor and problem entry remain reachable in desktop",
  // Existing 0-token browser paths run against the built artifact, not only the dev server.
  "Tutor trennt Lernfrage und explizite Problemmeldung mit strukturiertem Kontext",
  "Alltagssprachliche Problemmeldung geht mit einem Klick aus dem Chat an das Team (#147)",
  "Erkannte Problemmeldung lässt sich vor dem Senden bearbeiten (#147, #548)",
  "Tutor-Angebot lässt sich ablehnen und mehrdeutige Fragen werden zurückgefragt",
  "Problemmeldung lässt sich abbrechen, ohne Feedback oder Training-State zu verändern",
  "Problem-Shortcut bleibt bei 320px per Tastatur und Reduced Motion zugänglich",
  "Screenshot wird vor dem Dialog als PNG vorbereitet und kann vor Versand entfernt werden",
  "Screenshot zeigt den Zustand vor dem Dialog ohne Overlay und ohne fremde Bildschirmbereiche",
  "Diagnose-Link erhält seine Meldungsreferenz über die Anmeldung und zeigt ohne Berechtigung keine Daten",
] as const;

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const productionArtifactGrep = new RegExp(
  `(?:${productionArtifactTestTitles.map(escapeRegExp).join("|")})$`,
);

export default defineConfig({
  testDir: "./tests",
  testMatch: [
    "landing-page.spec.ts",
    "auth-gate-no-flash.spec.ts",
    "skill-profile.spec.ts",
    "copilot-modes.spec.ts",
    "vscode-basics.spec.ts",
    "mobile-landscape-tutor.spec.ts",
    "feedback-capture.spec.ts",
  ],
  grep: productionArtifactGrep,
  timeout: 30_000,
  expect: {
    timeout: 5_000,
  },
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: process.env.CI
    ? [
        ["line"],
        [
          "html",
          {
            outputFolder: "playwright-report-production-artifact",
            open: "never",
          },
        ],
      ]
    : "list",
  outputDir: "test-results-production-artifact",
  use: {
    baseURL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
  },
  projects: [
    {
      name: "production-artifact-chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
