import { defineFunction, secret } from "@aws-amplify/backend";

export const tutorRelay = defineFunction({
  name: "tutor-relay",
  entry: "./handler.js",
  // Amplify Hosting ends SSR requests after 30 s; the handler gives up after its own deadline.
  timeoutSeconds: 28,
  environment: {
    TUTOR_RELAY_KEY: secret("TUTOR_RELAY_KEY"),
    // Closed-beta policy (#486): prompts stay on the RMI-PC. Cloud-primary remains a later
    // configuration change; no application or provider contract needs to change for that rollback.
    TUTOR_RELAY_PRIMARY_MODEL: "gemma4:e4b@local",
    TUTOR_RELAY_FALLBACK_MODEL: "",
    // The selected local model spent the 500-token budget on hidden reasoning unless reasoning was
    // disabled. The exact setting below is covered by the real 40-case quality gate in #575.
    TUTOR_RELAY_REASONING_EFFORT: "none",
    // This is the non-interactive SSH host alias actually configured for the relay owner on RMI.
    TUTOR_RELAY_SSH_HOST: "nas_192_168_178_81",
  },
});
