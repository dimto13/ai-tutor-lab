import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import test from "node:test";

// #640: Email self-service registration is open to everyone. There is no invite/allowlist gate;
// tenant membership stays server-managed and is assigned only after Cognito confirmed the email.

test("auth backend wires no pre-sign-up admission gate", async () => {
  const authResource = await readFile("amplify/auth/resource.ts", "utf8");

  assert.doesNotMatch(authResource, /preSignUp/);
  assert.doesNotMatch(authResource, /BETA_ALLOWED_EMAILS|allowlist/i);
  assert.match(authResource, /postConfirmation:\s*tenantPostConfirmation/);
  await assert.rejects(access("amplify/auth/pre-sign-up/handler.js"));
  await assert.rejects(access("amplify/auth/pre-sign-up/resource.ts"));
  await assert.rejects(access("amplify/auth/beta-access.js"));
});

test("post-confirmation provisions every confirmed sign-up without an allowlist", async () => {
  const [resource, handler] = await Promise.all([
    readFile("amplify/auth/post-confirmation/resource.ts", "utf8"),
    readFile("amplify/auth/post-confirmation/handler.js", "utf8"),
  ]);

  assert.doesNotMatch(resource, /BETA_ALLOWED_EMAILS/);
  assert.doesNotMatch(handler, /isBetaAllowed|BETA_ALLOWED_EMAILS|allowlist/i);

  const triggerGate = handler.search(
    /triggerSource\s*!==\s*["']PostConfirmation_ConfirmSignUp["']/,
  );
  const groupMutation = handler.search(/new\s+AdminAddUserToGroupCommand\(/);
  assert.ok(triggerGate >= 0, "only first sign-up confirmation may provision a tenant");
  assert.ok(groupMutation > triggerGate, "group mutation must follow the trigger-source gate");
  assert.doesNotMatch(handler, /localStorage|clientParameter|clientMetadata|queryString/i);
});

test("password-reset confirmation returns the event without any group mutation", async () => {
  const { handler } = await import("../../amplify/auth/post-confirmation/handler.js");
  const event = {
    triggerSource: "PostConfirmation_ConfirmForgotPassword",
    userPoolId: "us-east-1_test",
    userName: "subject-1",
    request: { userAttributes: { sub: "subject-1", email: "learner@example.test" } },
  };

  // Returning before the runtime-resolved SDK import proves no Cognito call can happen here.
  assert.equal(await handler(event), event);
});

test("web auth no longer presents registration as invite-only", async () => {
  const source = await readFile("apps/web/src/auth/adapters/cognitoAuthService.ts", "utf8");

  assert.doesNotMatch(source, /BETA_ACCESS_DENIED/);
  assert.doesNotMatch(source, /eingeladene Tester/);
});
