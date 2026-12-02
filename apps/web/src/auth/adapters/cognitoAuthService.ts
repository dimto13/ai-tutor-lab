import type { AuthService, AuthSession, SignInResult, SignUpResult } from "../authService";
import { parseApplicationRolesFromGroups } from "../roles.ts";
import {
  createAmplifyCognitoClient,
  type AmplifyCognitoClientOptions,
  type CognitoAuthClient,
} from "./awsCognitoClient.ts";

const BETA_ACCESS_DENIED_MARKER = "BETA_ACCESS_DENIED";
const BETA_ACCESS_DENIED_MESSAGE =
  "Diese geschlossene Beta ist aktuell nur für eingeladene Tester verfügbar.";

function toAuthSession(
  snapshot: Awaited<ReturnType<CognitoAuthClient["getSession"]>>,
): AuthSession | null {
  if (!snapshot) return null;

  return {
    identity: {
      userId: snapshot.userId,
      tenantId: snapshot.tenantId,
      email: snapshot.email,
      displayName: snapshot.displayName,
      roles: parseApplicationRolesFromGroups(snapshot.roles),
    },
    accessToken: snapshot.accessToken,
    expiresAt: snapshot.expiresAt,
  };
}

function betaAccessError(error: unknown): Error | null {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes(BETA_ACCESS_DENIED_MARKER)
    ? new Error(BETA_ACCESS_DENIED_MESSAGE, { cause: error })
    : null;
}

// Only recognized connection/system failures receive retry-later guidance.
// Keep rejected-session detection separate and strict: these names must never
// trigger token cleanup or change whether an existing session is valid.
const TEMPORARY_SIGN_IN_ERROR_NAMES = new Set([
  "NetworkError",
  "TimeoutError",
  "AbortError",
  "ServiceUnavailableException",
  "InternalErrorException",
  "TooManyRequestsException",
  "ThrottlingException",
]);

function isTemporarySignInError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    typeof error.name === "string" &&
    TEMPORARY_SIGN_IN_ERROR_NAMES.has(error.name)
  );
}

function safeSignInError(error: unknown): Error {
  const betaError = betaAccessError(error);
  if (betaError) return betaError;

  return new Error(
    isTemporarySignInError(error)
      ? "Die Anmeldung ist vorübergehend nicht verfügbar. Bitte überprüfe deine Verbindung oder versuche es später erneut."
      : "Anmeldung fehlgeschlagen. Bitte überprüfe deine Angaben und versuche es erneut.",
    { cause: error },
  );
}

const AUTH_ACTION_ERROR_MESSAGES = {
  signUp: {
    generic: "Registrierung fehlgeschlagen. Bitte überprüfe deine Angaben und versuche es erneut.",
    temporary:
      "Die Registrierung ist vorübergehend nicht verfügbar. Bitte versuche es später erneut.",
  },
  confirmSignUp: {
    generic: "E-Mail-Bestätigung fehlgeschlagen. Bitte überprüfe den Code und versuche es erneut.",
    temporary:
      "Die E-Mail-Bestätigung ist vorübergehend nicht verfügbar. Bitte versuche es später erneut.",
  },
  resendSignUpCode: {
    generic: "Bestätigungscode konnte nicht gesendet werden. Bitte versuche es erneut.",
    temporary:
      "Der Bestätigungscode konnte vorübergehend nicht gesendet werden. Bitte versuche es später erneut.",
  },
} as const;

function safeAuthActionError(
  error: unknown,
  operation: keyof typeof AUTH_ACTION_ERROR_MESSAGES,
): Error {
  const betaError = betaAccessError(error);
  if (betaError) return betaError;

  const messages = AUTH_ACTION_ERROR_MESSAGES[operation];
  return new Error(isTemporarySignInError(error) ? messages.temporary : messages.generic, {
    cause: error,
  });
}

export function createCognitoAuthService(
  client: CognitoAuthClient = createAmplifyCognitoClient(),
): AuthService {
  return {
    async getSession() {
      return toAuthSession(await client.getSession());
    },

    async refreshSession() {
      return toAuthSession(await client.getSession(true));
    },

    async signIn(request): Promise<SignInResult> {
      if (request.method === "oidc") {
        try {
          await client.signInWithOidc(request.providerId);
        } catch (error) {
          throw safeSignInError(error);
        }
        return { status: "redirecting" };
      }

      let outcome: Awaited<ReturnType<CognitoAuthClient["signInWithPassword"]>>;
      try {
        outcome = await client.signInWithPassword(request.identifier, request.password);
      } catch (error) {
        throw safeSignInError(error);
      }
      if (outcome === "confirm_sign_up") {
        return {
          status: "confirmation_required",
          email: request.identifier,
        };
      }
      if (outcome !== "done") {
        throw new Error("Authentication requires an additional verification step.");
      }

      let snapshot: Awaited<ReturnType<CognitoAuthClient["getSession"]>>;
      try {
        snapshot = await client.getSession();
      } catch (error) {
        throw safeSignInError(error);
      }
      const session = toAuthSession(snapshot);
      if (!session) {
        throw new Error("Authentication completed without an available user session.");
      }

      return {
        status: "authenticated",
        session,
      };
    },

    async signUp(request): Promise<SignUpResult> {
      let outcome: Awaited<ReturnType<CognitoAuthClient["signUpWithPassword"]>>;
      try {
        outcome = await client.signUpWithPassword(request.email, request.password);
      } catch (error) {
        throw safeAuthActionError(error, "signUp");
      }

      if (outcome.status === "requires_action") {
        throw new Error("Registration requires an additional verification step.");
      }

      if (outcome.status === "confirmation_required") {
        return {
          status: "confirmation_required",
          email: request.email,
          destination: outcome.destination,
        };
      }

      return {
        status: "complete",
        email: request.email,
      };
    },

    async confirmSignUp(request) {
      let outcome: Awaited<ReturnType<CognitoAuthClient["confirmSignUp"]>>;
      try {
        outcome = await client.confirmSignUp(request.email, request.confirmationCode);
      } catch (error) {
        throw safeAuthActionError(error, "confirmSignUp");
      }
      if (outcome !== "done") {
        throw new Error("Registration confirmation requires an additional verification step.");
      }
    },

    async resendSignUpCode(request) {
      let destination: Awaited<ReturnType<CognitoAuthClient["resendSignUpCode"]>>;
      try {
        destination = await client.resendSignUpCode(request.email);
      } catch (error) {
        throw safeAuthActionError(error, "resendSignUpCode");
      }
      return { email: request.email, destination };
    },

    async signOut() {
      await client.signOut();
    },
  };
}

export function createDefaultCognitoAuthService(
  options: AmplifyCognitoClientOptions = {},
): AuthService {
  return createCognitoAuthService(createAmplifyCognitoClient(options));
}
