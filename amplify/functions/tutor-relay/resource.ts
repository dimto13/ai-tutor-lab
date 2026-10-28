import { defineFunction, secret } from "@aws-amplify/backend";

export const tutorRelay = defineFunction({
  name: "tutor-relay",
  entry: "./handler.js",
  // Amplify Hosting ends SSR requests after 30 s; the handler gives up after its own deadline.
  timeoutSeconds: 28,
  environment: {
    TUTOR_RELAY_KEY: secret("TUTOR_RELAY_KEY"),
    // Owner #611 supersedes #486: cloud inference through the NAS account rotator.
    // Selected using the same 40-case #575 matrix; no silent local fallback.
    TUTOR_RELAY_PRIMARY_MODEL: "gemma4:31b",
    TUTOR_RELAY_FALLBACK_MODEL: "",
    TUTOR_RELAY_REASONING_EFFORT: "none",
    // This is the non-interactive SSH host alias actually configured for the relay owner on RMI.
    TUTOR_RELAY_SSH_HOST: "nas_192_168_178_81",
  },
});
