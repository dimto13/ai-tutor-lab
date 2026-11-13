import assert from "node:assert/strict";
import test from "node:test";

import { cognitoUserPoolsTokenProvider } from "aws-amplify/auth/cognito";

import {
  createAmplifyCognitoClient,
  type AmplifyCognitoClientOptions,
  type CognitoAuthClient,
} from "../src/auth/adapters/awsCognitoClient.ts";
import { createCognitoAuthService } from "../src/auth/adapters/cognitoAuthService.ts";

type AuthApi = NonNullable<AmplifyCognitoClientOptions["authApi"]>;

function rejectedSession(): Error {
  return Object.assign(new Error("Access Token has been revoked"), {
    name: "NotAuthorizedException",
  });
}

function validTokens() {
  return {
    tokens: {
      idToken: { payload: { sub: "learner-1", email: "learner@example.test" } },
      accessToken: {
        payload: { sub: "learner-1", exp: 1_900_000_000 },
        toString: () => "test-token",
      },
    },
  };
}

test("a rejected GetUser clears the local Cognito session and allows same-browser sign-in (#573)", async () => {
  let rejected = true;
  let cleared = false;
  let signInCalls = 0;
  const client = createAmplifyCognitoClient({
    configure: async () => undefined,
    clearRejectedSession: async () => {
      cleared = true;
    },
    authApi: {
      fetchAuthSession: async () => validTokens(),
      fetchUserAttributes: async () => {
        if (rejected) {
          rejected = false;
          throw rejectedSession();
        }
        return { email: "learner@example.test" };
      },
      signOut: async () => {
        throw new Error("Network sign-out must not be called during recovery.");
      },
      signIn: async () => {
        signInCalls += 1;
        if (!cleared) {
          throw Object.assign(new Error("There is already a signed in user."), {
            name: "UserAlreadyAuthenticatedException",
          });
        }
        return { isSignedIn: true, nextStep: { signInStep: "DONE" } };
      },
    } as unknown as AuthApi,
  });

  assert.equal(await client.getSession(), null);
  assert.equal(cleared, true, "local sign-out must complete before a new sign-in");
  assert.equal(await client.signInWithPassword("learner@example.test", "password"), "done");
  assert.equal(signInCalls, 1);
  assert.equal((await client.getSession())?.userId, "learner-1");
});

test("rejected sessions recover without waiting for a network-backed sign-out", async () => {
  let cleared = 0;
  let remoteSignOutCalls = 0;
  const client = createAmplifyCognitoClient({
    configure: async () => undefined,
    clearRejectedSession: async () => {
      cleared += 1;
    },
    authApi: {
      fetchAuthSession: async () => validTokens(),
      fetchUserAttributes: async () => {
        throw rejectedSession();
      },
      // Amplify signOut can await RevokeToken before deleting local tokens.
      // This would fail offline; rejected-session recovery must never call it.
      signOut: async () => {
        remoteSignOutCalls += 1;
        throw new Error("RevokeToken is unreachable offline");
      },
      signIn: async () => ({ isSignedIn: true, nextStep: { signInStep: "DONE" } }),
    } as unknown as AuthApi,
  });

  assert.equal(await client.getSession(), null);
  assert.equal(cleared, 1, "local tokens must be cleared without remote revocation");
  assert.equal(remoteSignOutCalls, 0);
  assert.equal(await client.signInWithPassword("learner@example.test", "password"), "done");
  assert.equal(remoteSignOutCalls, 0);
});

test("default Cognito token store clears a rejected session offline without deleting unrelated data", async () => {
  const tokenStore = cognitoUserPoolsTokenProvider.authTokenStore;
  const originalStorage = tokenStore.getKeyValueStorage();
  const records = new Map<string, string>();
  const storage = {
    async getItem(key: string) {
      return records.get(key) ?? null;
    },
    async setItem(key: string, value: string) {
      records.set(key, value);
    },
    async removeItem(key: string) {
      records.delete(key);
    },
    async clear() {
      records.clear();
    },
  };
  const clientId = "local-recovery-test-client";
  const username = "local-recovery-test-user";
  const prefix = `CognitoIdentityServiceProvider.${clientId}.${username}`;
  const lastUserKey = `CognitoIdentityServiceProvider.${clientId}.LastAuthUser`;

  try {
    tokenStore.setKeyValueStorage(storage);
    tokenStore.setAuthConfig({
      Cognito: { userPoolId: "eu-central-1_test", userPoolClientId: clientId },
    } as Parameters<typeof tokenStore.setAuthConfig>[0]);

    await storage.setItem(lastUserKey, username);
    await storage.setItem(`${prefix}.accessToken`, "old-access-token");
    await storage.setItem(`${prefix}.refreshToken`, "old-refresh-token");
    await storage.setItem(`${prefix}.idToken`, "old-id-token");
    await storage.setItem("app:unrelated", "must-survive");

    let remoteSignOutCalls = 0;
    const client = createAmplifyCognitoClient({
      configure: async () => undefined,
      authApi: {
        fetchAuthSession: async () => validTokens(),
        fetchUserAttributes: async () => {
          throw rejectedSession();
        },
        signOut: async () => {
          remoteSignOutCalls += 1;
          throw new Error("Network sign-out is unavailable");
        },
      } as unknown as AuthApi,
    });

    assert.equal(await client.getSession(), null);
    assert.equal(remoteSignOutCalls, 0, "recovery must not contact Cognito for sign-out");
    for (const key of ["accessToken", "refreshToken", "idToken"]) {
      assert.equal(await storage.getItem(`${prefix}.${key}`), null);
    }
    assert.equal(await storage.getItem(lastUserKey), null);
    assert.equal(await storage.getItem("app:unrelated"), "must-survive");
  } finally {
    tokenStore.setKeyValueStorage(originalStorage);
  }
});

test("a rejected forced token refresh also clears the local session", async () => {
  let cleared = 0;
  const client = createAmplifyCognitoClient({
    configure: async () => undefined,
    clearRejectedSession: async () => {
      cleared += 1;
    },
    authApi: {
      fetchAuthSession: async () => {
        throw rejectedSession();
      },
    } as unknown as AuthApi,
  });

  assert.equal(await client.getSession(true), null);
  assert.equal(cleared, 1);
});

test("definitive Cognito token rejections always complete local cleanup", async () => {
  // Match the definitive refresh-error names used by Amplify's TokenOrchestrator.
  // Unlike transient failures, these cannot preserve the rejected credentials.
  const rejectedNames = [
    "NotAuthorizedException",
    "TokenRevokedException",
    "UserNotFoundException",
    "PasswordResetRequiredException",
    "UserNotConfirmedException",
    "RefreshTokenReuseException",
    "UserUnAuthenticatedException",
  ];

  for (const name of rejectedNames) {
    let localCleanupCalls = 0;
    const client = createAmplifyCognitoClient({
      configure: async () => undefined,
      clearRejectedSession: async () => {
        localCleanupCalls += 1;
      },
      authApi: {
        fetchAuthSession: async () => {
          throw Object.assign(new Error("Rejected Cognito token"), { name });
        },
        signOut: async () => {
          throw new Error("Definitive refresh rejection must not use remote sign-out");
        },
      } as unknown as AuthApi,
    });

    assert.equal(await client.getSession(true), null, `${name} must invalidate the session`);
    assert.equal(localCleanupCalls, 1, `${name} must finish exactly one local cleanup`);
  }
});

test("temporary Cognito refresh errors preserve the local session for later retry", async () => {
  const transientNames = [
    "NetworkError",
    "TimeoutError",
    "ServiceUnavailableException",
    "TooManyRequestsException",
    "InternalErrorException",
  ];

  for (const name of transientNames) {
    let localCleanupCalls = 0;
    const client = createAmplifyCognitoClient({
      configure: async () => undefined,
      clearRejectedSession: async () => {
        localCleanupCalls += 1;
      },
      authApi: {
        fetchAuthSession: async () => {
          throw Object.assign(new Error("Temporary Cognito failure"), { name });
        },
      } as unknown as AuthApi,
    });

    await assert.rejects(client.getSession(true), { name }, `${name} should remain retryable`);
    assert.equal(localCleanupCalls, 0, `${name} must not delete valid cached credentials`);
  }
});

test("transient GetUser errors do not discard potentially valid tokens", async () => {
  let cleared = 0;
  const client = createAmplifyCognitoClient({
    configure: async () => undefined,
    clearRejectedSession: async () => {
      cleared += 1;
    },
    authApi: {
      fetchAuthSession: async () => validTokens(),
      fetchUserAttributes: async () => {
        throw Object.assign(new Error("Service unavailable"), { name: "NetworkError" });
      },
    } as unknown as AuthApi,
  });

  await assert.rejects(client.getSession(), /Service unavailable/);
  assert.equal(cleared, 0);
});

test("forced refresh without tokens awaits local cleanup before bounded sign-in retry", async () => {
  let cleared = false;
  let cleanupCalls = 0;
  let loginCalls = 0;
  const refreshFlags: boolean[] = [];
  const client = createAmplifyCognitoClient({
    configure: async () => undefined,
    clearRejectedSession: async () => {
      cleanupCalls += 1;
      await Promise.resolve();
      cleared = true;
    },
    authApi: {
      fetchAuthSession: async ({ forceRefresh }: { forceRefresh?: boolean } = {}) => {
        refreshFlags.push(Boolean(forceRefresh));
        return { tokens: undefined };
      },
      signOut: async () => {
        throw new Error("Remote sign-out must not run during local recovery.");
      },
      signIn: async () => {
        loginCalls += 1;
        if (loginCalls === 1) {
          throw Object.assign(new Error("There is already a signed in user."), {
            name: "UserAlreadyAuthenticatedException",
          });
        }
        assert.equal(cleared, true, "retry must wait for the local cleanup to finish");
        return { isSignedIn: true, nextStep: { signInStep: "DONE" } };
      },
    } as unknown as AuthApi,
  });

  assert.equal(await client.signInWithPassword("learner@example.test", "password"), "done");
  assert.deepEqual(refreshFlags, [true]);
  assert.equal(cleanupCalls, 1, "forced null-token response needs exactly one local cleanup");
  assert.equal(loginCalls, 2, "retry once, never indefinitely");
});

test("ordinary anonymous session checks do not clear local Cognito storage", async () => {
  let cleanupCalls = 0;
  const client = createAmplifyCognitoClient({
    configure: async () => undefined,
    clearRejectedSession: async () => {
      cleanupCalls += 1;
    },
    authApi: {
      fetchAuthSession: async () => ({ tokens: undefined }),
    } as unknown as AuthApi,
  });

  assert.equal(await client.getSession(), null);
  assert.equal(cleanupCalls, 0, "non-forced anonymous reads must not clear tokens");
  assert.equal(await client.getSession(true), null);
  assert.equal(cleanupCalls, 1, "forced empty session completes local cleanup");
});

test("direct sign-in retries once after forced validation clears revoked tokens", async () => {
  let signInCalls = 0;
  let signOutCalls = 0;
  const refreshFlags: boolean[] = [];
  const client = createAmplifyCognitoClient({
    configure: async () => undefined,
    clearRejectedSession: async () => {
      signOutCalls += 1;
    },
    authApi: {
      fetchAuthSession: async ({ forceRefresh }: { forceRefresh?: boolean } = {}) => {
        refreshFlags.push(Boolean(forceRefresh));
        return validTokens();
      },
      fetchUserAttributes: async () => {
        throw rejectedSession();
      },

      signIn: async () => {
        signInCalls += 1;
        if (signInCalls === 1) {
          throw Object.assign(new Error("There is already a signed in user."), {
            name: "UserAlreadyAuthenticatedException",
          });
        }
        return { isSignedIn: true, nextStep: { signInStep: "DONE" } };
      },
    } as unknown as AuthApi,
  });

  assert.equal(await client.signInWithPassword("learner@example.test", "password"), "done");
  assert.deepEqual(refreshFlags, [true]);
  assert.equal(signOutCalls, 1);
  assert.equal(signInCalls, 2, "one bounded retry, never a loop");
});

test("direct sign-in preserves a valid existing session rather than signing it out", async () => {
  let signInCalls = 0;
  let signOutCalls = 0;
  const client = createAmplifyCognitoClient({
    configure: async () => undefined,
    clearRejectedSession: async () => {
      signOutCalls += 1;
    },
    authApi: {
      fetchAuthSession: async () => validTokens(),
      fetchUserAttributes: async () => ({ email: "learner@example.test" }),

      signIn: async () => {
        signInCalls += 1;
        throw Object.assign(new Error("Already signed in"), {
          name: "UserAlreadyAuthenticatedException",
        });
      },
    } as unknown as AuthApi,
  });

  await assert.rejects(client.signInWithPassword("other@example.test", "password"), {
    name: "UserAlreadyAuthenticatedException",
  });
  assert.equal(signInCalls, 1);
  assert.equal(signOutCalls, 0);
});

test("direct sign-in never clears a session when validation fails transiently", async () => {
  let signInCalls = 0;
  let signOutCalls = 0;
  const client = createAmplifyCognitoClient({
    configure: async () => undefined,
    clearRejectedSession: async () => {
      signOutCalls += 1;
    },
    authApi: {
      fetchAuthSession: async () => validTokens(),
      fetchUserAttributes: async () => {
        throw Object.assign(new Error("Temporary network failure"), { name: "NetworkError" });
      },

      signIn: async () => {
        signInCalls += 1;
        throw Object.assign(new Error("Already signed in"), {
          name: "UserAlreadyAuthenticatedException",
        });
      },
    } as unknown as AuthApi,
  });

  await assert.rejects(
    client.signInWithPassword("learner@example.test", "password"),
    /Temporary network failure/,
  );
  assert.equal(signInCalls, 1);
  assert.equal(signOutCalls, 0);
});

test("failed local token clear does not falsely report a recovered session", async () => {
  const client = createAmplifyCognitoClient({
    configure: async () => undefined,
    clearRejectedSession: async () => {
      throw new Error("Local storage unavailable");
    },
    authApi: {
      fetchAuthSession: async () => validTokens(),
      fetchUserAttributes: async () => {
        throw rejectedSession();
      },
    } as unknown as AuthApi,
  });

  await assert.rejects(client.getSession(), /Local storage unavailable/);
});

test("injected Cognito configuration is cached across concurrent session checks", async () => {
  let configureCalls = 0;
  const client = createAmplifyCognitoClient({
    configure: async () => {
      configureCalls += 1;
    },
    authApi: {
      fetchAuthSession: async () => ({ tokens: undefined }),
    } as unknown as AuthApi,
  });

  assert.deepEqual(await Promise.all([client.getSession(), client.getSession()]), [null, null]);
  assert.equal(await client.getSession(), null);
  assert.equal(configureCalls, 1);
});

test("failed Cognito configuration is retried after a transient rejection", async () => {
  let configureCalls = 0;
  const client = createAmplifyCognitoClient({
    configure: async () => {
      configureCalls += 1;
      if (configureCalls === 1) throw new Error("Temporary configuration failure");
    },
    authApi: {
      fetchAuthSession: async () => ({ tokens: undefined }),
    } as unknown as AuthApi,
  });

  await assert.rejects(client.getSession(), /Temporary configuration failure/);
  assert.equal(await client.getSession(), null, "a rejected setup must not poison later calls");
  assert.equal(await client.getSession(), null);
  assert.equal(configureCalls, 2, "successful retry is cached");
});

test("registration, confirmation and code resend hide raw Cognito failures (#573)", async () => {
  const email = "learner@example.test";
  const operations = [
    {
      label: "Registrierung",
      execute: (providerError: Error) => {
        const service = createCognitoAuthService({
          signUpWithPassword: async () => {
            throw providerError;
          },
        } as unknown as CognitoAuthClient);
        return service.signUp({ email, password: "password" });
      },
    },
    {
      label: "E-Mail-Bestätigung",
      execute: (providerError: Error) => {
        const service = createCognitoAuthService({
          confirmSignUp: async () => {
            throw providerError;
          },
        } as unknown as CognitoAuthClient);
        return service.confirmSignUp({ email, confirmationCode: "123456" });
      },
    },
    {
      label: "Bestätigungscode",
      execute: (providerError: Error) => {
        const service = createCognitoAuthService({
          resendSignUpCode: async () => {
            throw providerError;
          },
        } as unknown as CognitoAuthClient);
        return service.resendSignUpCode({ email });
      },
    },
  ];

  for (const operation of operations) {
    for (const name of ["NotAuthorizedException", "TimeoutError"]) {
      const providerError = Object.assign(new Error("private Cognito endpoint and account"), {
        name,
      });
      await assert.rejects(
        operation.execute(providerError),
        (error: unknown) =>
          error instanceof Error &&
          error.cause === providerError &&
          error.message.includes(operation.label) &&
          !error.message.includes("private Cognito") &&
          (name === "TimeoutError"
            ? error.message.includes("vorübergehend") && error.message.includes("später")
            : !error.message.includes("vorübergehend")),
        operation.label + " must not leak the provider message for " + name,
      );
    }

    const betaError = new Error("BETA_ACCESS_DENIED: internal group policy");
    await assert.rejects(
      operation.execute(betaError),
      (error: unknown) =>
        error instanceof Error &&
        error.message ===
          "Diese geschlossene Beta ist aktuell nur für eingeladene Tester verfügbar." &&
        error.cause === betaError,
      operation.label + " must preserve the safe beta-access message",
    );
  }
});

test("sign-in failures expose a neutral German message, not the Cognito provider text", async () => {
  const providerError = Object.assign(new Error("There is already a signed in user."), {
    name: "UserAlreadyAuthenticatedException",
  });
  const service = createCognitoAuthService({
    signInWithPassword: async () => {
      throw providerError;
    },
  } as unknown as CognitoAuthClient);

  await assert.rejects(
    service.signIn({
      method: "password",
      identifier: "learner@example.test",
      password: "password",
    }),
    (error: unknown) =>
      error instanceof Error &&
      error.message.includes("Anmeldung fehlgeschlagen") &&
      !error.message.includes("signed in user") &&
      error.cause === providerError,
  );
});

test("temporary Cognito connection and system failures have retry-later guidance with a preserved cause", async () => {
  const temporaryErrorNames = [
    "NetworkError",
    "TimeoutError",
    "AbortError",
    "ServiceUnavailableException",
    "InternalErrorException",
    "TooManyRequestsException",
    "ThrottlingException",
  ];

  for (const name of temporaryErrorNames) {
    const providerError = Object.assign(new Error("Sensitive provider detail"), { name });
    const service = createCognitoAuthService({
      signInWithPassword: async () => {
        throw providerError;
      },
    } as unknown as CognitoAuthClient);

    await assert.rejects(
      service.signIn({
        method: "password",
        identifier: "learner@example.test",
        password: "password",
      }),
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes("vorübergehend nicht verfügbar") &&
        error.message.includes("später erneut") &&
        !error.message.includes("Sensitive provider detail") &&
        !error.message.includes("Angaben") &&
        error.cause === providerError,
      `temporary ${name} must not be reported as invalid credentials`,
    );
  }
});

test("temporary OIDC redirect failures are also sanitized without losing their cause", async () => {
  const providerError = Object.assign(new Error("private OIDC endpoint"), {
    name: "TimeoutError",
  });
  const service = createCognitoAuthService({
    signInWithOidc: async () => {
      throw providerError;
    },
  } as unknown as CognitoAuthClient);

  await assert.rejects(
    service.signIn({ method: "oidc", providerId: "test-provider" }),
    (error: unknown) =>
      error instanceof Error &&
      error.message.includes("vorübergehend nicht verfügbar") &&
      !error.message.includes("private OIDC endpoint") &&
      error.cause === providerError,
  );
});

test("credential rejection is not confused with a temporary network failure", async () => {
  const providerError = Object.assign(new Error("NetworkError text in provider response"), {
    name: "NotAuthorizedException",
  });
  const service = createCognitoAuthService({
    signInWithPassword: async () => {
      throw providerError;
    },
  } as unknown as CognitoAuthClient);

  await assert.rejects(
    service.signIn({
      method: "password",
      identifier: "learner@example.test",
      password: "password",
    }),
    (error: unknown) =>
      error instanceof Error &&
      error.message.includes("Bitte überprüfe deine Angaben") &&
      !error.message.includes("vorübergehend") &&
      !error.message.includes("NetworkError text") &&
      error.cause === providerError,
  );
});

test("beta-access denial retains its user-safe message and the original cause", async () => {
  const providerError = new Error("BETA_ACCESS_DENIED: private group name");
  const service = createCognitoAuthService({
    signInWithPassword: async () => {
      throw providerError;
    },
  } as unknown as CognitoAuthClient);

  await assert.rejects(
    service.signIn({
      method: "password",
      identifier: "learner@example.test",
      password: "password",
    }),
    (error: unknown) =>
      error instanceof Error &&
      error.message ===
        "Diese geschlossene Beta ist aktuell nur für eingeladene Tester verfügbar." &&
      error.cause === providerError,
  );
});
