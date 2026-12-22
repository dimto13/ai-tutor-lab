import { Amplify } from "aws-amplify";
import { cognitoUserPoolsTokenProvider } from "aws-amplify/auth/cognito";
import {
  confirmSignIn,
  confirmSignUp as amplifyConfirmSignUp,
  fetchAuthSession,
  fetchUserAttributes,
  resendSignUpCode as amplifyResendSignUpCode,
  signIn,
  signInWithRedirect,
  signOut,
  signUp as amplifySignUp,
} from "aws-amplify/auth";
import { Hub } from "aws-amplify/utils";

export interface CognitoSessionSnapshot {
  userId: string;
  tenantId: string | null;
  email: string | null;
  displayName: string | null;
  roles: readonly string[];
  accessToken: string | null;
  expiresAt: string | null;
}

export type CognitoSignInOutcome =
  "done" | "confirm_sign_up" | "new_password_required" | "requires_action";

export type CognitoSignUpOutcome =
  | {
      status: "complete";
    }
  | {
      status: "confirmation_required";
      destination: string | null;
    }
  | {
      status: "requires_action";
    };

export interface CognitoAuthClient {
  getSession(forceRefresh?: boolean): Promise<CognitoSessionSnapshot | null>;
  signInWithPassword(identifier: string, password: string): Promise<CognitoSignInOutcome>;
  completeNewPassword(newPassword: string): Promise<CognitoSignInOutcome>;
  signInWithOidc(providerId: string): Promise<void>;
  signUpWithPassword(email: string, password: string): Promise<CognitoSignUpOutcome>;
  confirmSignUp(email: string, confirmationCode: string): Promise<"done" | "requires_action">;
  resendSignUpCode(email: string): Promise<string | null>;
  signOut(): Promise<void>;
}

export interface AmplifyCognitoClientOptions {
  outputsUrl?: string;
  // Adapter-local injection for deterministic Cognito rejection/recovery tests.
  configure?: () => Promise<void>;
  // Only the rejected-session path: clear cached tokens without a revoke request.
  clearRejectedSession?: () => Promise<void>;
  authApi?: Partial<{
    fetchAuthSession: typeof fetchAuthSession;
    fetchUserAttributes: typeof fetchUserAttributes;
    signIn: typeof signIn;
    confirmSignIn: typeof confirmSignIn;
    signOut: typeof signOut;
  }>;
}

const OAUTH_CALLBACK_TIMEOUT_MS = 15_000;
const TENANT_GROUP_PREFIX = "tenant:";
const REJECTED_SESSION_ERRORS = new Set([
  "NotAuthorizedException",
  "TokenRevokedException",
  "UserNotFoundException",
  "PasswordResetRequiredException",
  "UserNotConfirmedException",
  "RefreshTokenReuseException",
  "UserUnAuthenticatedException",
]);

function isRejectedSessionError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    typeof error.name === "string" &&
    REJECTED_SESSION_ERRORS.has(error.name)
  );
}

function isAlreadyAuthenticatedError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    error.name === "UserAlreadyAuthenticatedException"
  );
}

function signInOutcome(result: Awaited<ReturnType<typeof signIn>>): CognitoSignInOutcome {
  if (result.isSignedIn || result.nextStep.signInStep === "DONE") return "done";
  switch (result.nextStep.signInStep) {
    case "CONFIRM_SIGN_UP":
      return "confirm_sign_up";
    // Accounts created by an administrator start with a temporary password (#648).
    case "CONFIRM_SIGN_IN_WITH_NEW_PASSWORD_REQUIRED":
      return "new_password_required";
    default:
      return "requires_action";
  }
}

function stringClaim(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function stringArrayClaim(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

function tenantIdFromGroups(groups: readonly string[], userId: string): string {
  let tenantId: string | null = null;

  for (const group of groups) {
    if (!group.startsWith(TENANT_GROUP_PREFIX)) continue;
    const candidate = group.slice(TENANT_GROUP_PREFIX.length);
    if (!candidate) throw new Error("Authenticated Cognito session has invalid tenant membership.");
    if (tenantId !== null && tenantId !== candidate) {
      throw new Error("Authenticated Cognito session has multiple tenant memberships.");
    }
    tenantId = candidate;
  }

  return tenantId ?? `personal:${userId}`;
}

function expirationIso(expiration: unknown): string | null {
  if (typeof expiration !== "number" || !Number.isFinite(expiration)) return null;
  return new Date(expiration * 1000).toISOString();
}

function isOauthRedirectCallback(search: string): boolean {
  const params = new URLSearchParams(search);
  return params.has("state") && (params.has("code") || params.has("error"));
}

async function enableOauthListener(): Promise<void> {
  if (!isOauthRedirectCallback(window.location.search)) {
    await import("aws-amplify/auth/enable-oauth-listener");
    return;
  }

  let cancelHubListener: () => void = () => undefined;
  let timeoutId: number | null = null;

  const redirectCompletion = new Promise<void>((resolve, reject) => {
    const settle = (callback: () => void) => {
      if (timeoutId !== null) window.clearTimeout(timeoutId);
      cancelHubListener();
      callback();
    };

    cancelHubListener = Hub.listen("auth", ({ payload }) => {
      if (payload.event === "signInWithRedirect") {
        settle(resolve);
        return;
      }

      if (payload.event === "signInWithRedirect_failure") {
        const detail = payload.data instanceof Error ? payload.data.message : "Unknown OAuth error";
        settle(() => reject(new Error(`OIDC sign-in failed: ${detail}`)));
      }
    });

    timeoutId = window.setTimeout(() => {
      settle(() => reject(new Error("Timed out while completing the OIDC sign-in redirect.")));
    }, OAUTH_CALLBACK_TIMEOUT_MS);
  });

  try {
    await import("aws-amplify/auth/enable-oauth-listener");
    await redirectCompletion;
  } catch (error) {
    if (timeoutId !== null) window.clearTimeout(timeoutId);
    cancelHubListener();
    throw error;
  }
}

export function createAmplifyCognitoClient(
  options: AmplifyCognitoClientOptions = {},
): CognitoAuthClient {
  const outputsUrl = options.outputsUrl ?? "/amplify_outputs.json";
  const authApi = {
    fetchAuthSession,
    fetchUserAttributes,
    signIn,
    confirmSignIn,
    signOut,
    ...options.authApi,
  };
  const clearRejectedSession =
    options.clearRejectedSession ??
    (() => cognitoUserPoolsTokenProvider.authTokenStore.clearTokens());
  let configurationPromise: Promise<void> | null = null;

  const ensureConfigured = async () => {
    if (configurationPromise) return configurationPromise;

    configurationPromise = (async () => {
      if (options.configure) {
        await options.configure();
        return;
      }
      if (typeof window === "undefined") {
        throw new Error("Cognito browser authentication cannot be configured during SSR.");
      }

      const response = await fetch(outputsUrl, { cache: "no-store" });
      if (!response.ok) {
        throw new Error(`Unable to load Amplify client configuration (HTTP ${response.status}).`);
      }

      const outputs = (await response.json()) as Parameters<typeof Amplify.configure>[0];
      Amplify.configure(outputs);
      await enableOauthListener();
    })().catch((error) => {
      configurationPromise = null;
      throw error;
    });

    return configurationPromise;
  };

  const client: CognitoAuthClient = {
    async getSession(forceRefresh = false) {
      await ensureConfigured();

      try {
        const session = await authApi.fetchAuthSession({ forceRefresh });
        if (!session.tokens) {
          // Amplify can return no tokens after a rejected forced refresh while
          // its own asynchronous token cleanup is still running. Complete the
          // local cleanup before a same-browser sign-in attempts its one retry.
          if (forceRefresh) await clearRejectedSession();
          return null;
        }

        const rawAttributes = await authApi.fetchUserAttributes();
        const attributes = rawAttributes as Record<string, string | undefined>;
        const idTokenPayload = session.tokens.idToken?.payload ?? {};
        const accessTokenPayload = session.tokens.accessToken.payload;
        const userId = stringClaim(idTokenPayload["sub"]) ?? stringClaim(accessTokenPayload["sub"]);
        if (!userId)
          throw new Error("Authenticated Cognito session has no stable subject identifier.");
        const roles = stringArrayClaim(idTokenPayload["cognito:groups"]);

        return {
          userId,
          tenantId: tenantIdFromGroups(roles, userId),
          email: attributes["email"] ?? stringClaim(idTokenPayload["email"]),
          displayName: attributes["name"] ?? stringClaim(idTokenPayload["name"]),
          roles,
          accessToken: session.tokens.accessToken.toString(),
          expiresAt: expirationIso(accessTokenPayload["exp"]),
        };
      } catch (error) {
        if (!isRejectedSessionError(error)) throw error;
        // A rejected server session must not strand locally cached tokens.
        // Amplify signOut can wait for Cognito RevokeToken before local cleanup.
        // Clear only this browser's cached tokens; do not depend on the network.
        await clearRejectedSession();
        return null;
      }
    },

    async signInWithPassword(identifier, password) {
      await ensureConfigured();
      const authenticate = () => authApi.signIn({ username: identifier, password });
      let result: Awaited<ReturnType<typeof authApi.signIn>>;
      try {
        result = await authenticate();
      } catch (error) {
        if (!isAlreadyAuthenticatedError(error)) throw error;
        // Only retry if a forced server check confirms there is no valid session.
        // getSession clears rejected local tokens; transient failures never sign out.
        const cachedSession = await client.getSession(true);
        if (cachedSession) throw error;
        result = await authenticate();
      }
      return signInOutcome(result);
    },

    async completeNewPassword(newPassword) {
      await ensureConfigured();
      return signInOutcome(await authApi.confirmSignIn({ challengeResponse: newPassword }));
    },

    async signInWithOidc(providerId) {
      await ensureConfigured();
      await signInWithRedirect({ provider: { custom: providerId } });
    },

    async signUpWithPassword(email, password) {
      await ensureConfigured();
      const result = await amplifySignUp({
        username: email,
        password,
        options: {
          userAttributes: {
            email,
          },
        },
      });

      if (result.isSignUpComplete || result.nextStep.signUpStep === "DONE") {
        return { status: "complete" };
      }

      if (result.nextStep.signUpStep === "CONFIRM_SIGN_UP") {
        return {
          status: "confirmation_required",
          destination: result.nextStep.codeDeliveryDetails?.destination ?? null,
        };
      }

      return { status: "requires_action" };
    },

    async confirmSignUp(email, confirmationCode) {
      await ensureConfigured();
      const result = await amplifyConfirmSignUp({
        username: email,
        confirmationCode,
      });

      return result.isSignUpComplete || result.nextStep.signUpStep === "DONE"
        ? "done"
        : "requires_action";
    },

    async resendSignUpCode(email) {
      await ensureConfigured();
      const result = await amplifyResendSignUpCode({ username: email });
      return result.destination ?? null;
    },

    async signOut() {
      await ensureConfigured();
      await authApi.signOut();
    },
  };

  return client;
}
