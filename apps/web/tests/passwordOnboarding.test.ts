import assert from "node:assert/strict";
import test from "node:test";

import {
  createAmplifyCognitoClient,
  type AmplifyCognitoClientOptions,
  type CognitoAuthClient,
} from "../src/auth/adapters/awsCognitoClient.ts";
import { createCognitoAuthService } from "../src/auth/adapters/cognitoAuthService.ts";
import { passwordPolicyError } from "../src/auth/passwordPolicy.ts";

type AuthApi = NonNullable<AmplifyCognitoClientOptions["authApi"]>;

test("password rules name exactly what is missing (#648)", () => {
  const missingNumber = passwordPolicyError("Lernen-jetzt");
  assert.match(missingNumber ?? "", /Ziffer/);
  assert.doesNotMatch(missingNumber ?? "", /Großbuchstabe|Kleinbuchstabe|8 Zeichen/);

  assert.match(passwordPolicyError("Ab1!") ?? "", /mindestens 8 Zeichen/);
  assert.match(passwordPolicyError("lernen-2026") ?? "", /Großbuchstabe/);
  assert.match(passwordPolicyError("LERNEN-2026") ?? "", /Kleinbuchstabe/);
});

test("generated passwords are accepted with and without symbols (#648)", () => {
  for (const password of ["k7RmQz2vXp9LtWd", "hacvyz-5Wuqde-binrys", "aB3$kL9!xQ2#"]) {
    assert.equal(passwordPolicyError(password), null, password);
  }
});

test("rejected passwords and existing accounts get specific messages without provider text", async () => {
  const cases = [
    { name: "InvalidPasswordException", expected: /Passwortregeln/ },
    { name: "UsernameExistsException", expected: /bereits ein Lernkonto/ },
  ];
  for (const { name, expected } of cases) {
    const cause = Object.assign(new Error("private provider detail"), { name });
    const service = createCognitoAuthService({
      signUpWithPassword: async () => {
        throw cause;
      },
    } as unknown as CognitoAuthClient);

    await assert.rejects(
      service.signUp({ email: "learner@example.test", password: "password" }),
      (error: unknown) =>
        error instanceof Error &&
        expected.test(error.message) &&
        !error.message.includes("private provider detail") &&
        error.cause === cause,
    );
  }
});

test("Amplify new-password challenge is answered with the learner's own password", async () => {
  const responses: string[] = [];
  const client = createAmplifyCognitoClient({
    configure: async () => undefined,
    authApi: {
      signIn: (async () => ({
        isSignedIn: false,
        nextStep: { signInStep: "CONFIRM_SIGN_IN_WITH_NEW_PASSWORD_REQUIRED" },
      })) as AuthApi["signIn"],
      confirmSignIn: (async ({ challengeResponse }) => {
        responses.push(challengeResponse);
        return { isSignedIn: true, nextStep: { signInStep: "DONE" } };
      }) as AuthApi["confirmSignIn"],
    },
  });

  assert.equal(
    await client.signInWithPassword("learner@example.test", "initial"),
    "new_password_required",
  );
  assert.equal(await client.completeNewPassword("Own-Secret-1"), "done");
  assert.deepEqual(responses, ["Own-Secret-1"]);
});

test("an expired new-password step asks to sign in again with the initial password", async () => {
  const cause = Object.assign(new Error("Invalid session for the user."), {
    name: "NotAuthorizedException",
  });
  const service = createCognitoAuthService({
    completeNewPassword: async () => {
      throw cause;
    },
  } as unknown as CognitoAuthClient);

  await assert.rejects(
    service.completeNewPassword({ newPassword: "Own-Secret-1" }),
    (error: unknown) =>
      error instanceof Error && /erneut mit deinem Startpasswort/.test(error.message),
  );
});
