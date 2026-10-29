import { defineFunction, secret } from "@aws-amplify/backend";

export const feedbackIssue = defineFunction({
  name: "feedback-issue",
  resourceGroupName: "data",
  entry: "./handler.js",
  timeoutSeconds: 20,
  environment: {
    FEEDBACK_APP_ORIGIN: process.env["FEEDBACK_APP_ORIGIN"]?.trim() || "https://trainlabs.net",
    // Reuse the existing repository-scoped issues token; never expose it to the browser.
    FEEDBACK_GITHUB_TOKEN: secret("RUNTIME_INCIDENT_GITHUB_TOKEN"),
  },
});
