import type { AuthService, AuthSession, SignInResult, SignUpResult } from "../authService";
import { parseApplicationRolesFromGroups } from "../roles.ts";
import {
  createAmplifyCognitoClient,
  type AmplifyCognitoClientOptions,
  type CognitoAuthClient,
} from "./awsCognitoClient.ts";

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
  return new Error(
    isTemporarySignInError(error)
      ? "Die Anmeldung ist vorübergehend nicht verfügbar. Bitte überprüfe deine Verbindung oder versuche es später erneut."
      : "Anmeldung fehlgeschlagen. Bitte überprüfe deine Angaben und versuche es erneut.",
    { cause: error },
  );
}

function hasErrorName(error: unknown, name: string): boolean {
  return typeof error === "object" && error !== null && "name" in error && error.name === name;
}

const UNSUPPORTED_SIGN_IN_STEP_MESSAGE =
  "Für dieses Lernkonto ist ein weiterer Anmeldeschritt nötig, der hier nicht unterstützt wird.";

const PASSWORD_REJECTED_MESSAGE =
  "Dieses Passwort wurde nicht akzeptiert. Bitte wähle ein Passwort, das alle Passwortregeln erfüllt.";

const AUTH_ACTION_ERROR_MESSAGES = {
  completeNewPassword: {
    generic:
      "Das neue Passwort konnte nicht gespeichert werden. Bitte melde dich erneut mit deinem Startpasswort an.",
    temporary:
      "Das neue Passwort konnte vorübergehend nicht gespeichert werden. Bitte versuche es später erneut.",
  },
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
  if (hasErrorName(error, "InvalidPasswordException")) {
    return new Error(PASSWORD_REJECTED_MESSAGE, { cause: error });
  }
  if (operation === "signUp" && hasErrorName(error, "UsernameExistsException")) {
    return new Error(
      "Für diese E-Mail-Adresse gibt es bereits ein Lernkonto. Bitte melde dich an.",
      { cause: error },
    );
  }
  const messages = AUTH_ACTION_ERROR_MESSAGES[operation];
  return new Error(isTemporarySignInError(error) ? messages.temporary : messages.generic, {
    cause: error,
  });
}

export function createCognitoAuthService(
  client: CognitoAuthClient = createAmplifyCognitoClient(),
): AuthService {
  const authenticatedResult = async (): Promise<SignInResult> => {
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
    return { status: "authenticated", session };
  };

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
      if (outcome === "new_password_required") return { status: "new_password_required" };
      if (outcome !== "done") throw new Error(UNSUPPORTED_SIGN_IN_STEP_MESSAGE);

      return authenticatedResult();
    },

    async completeNewPassword(request): Promise<SignInResult> {
      let outcome: Awaited<ReturnType<CognitoAuthClient["completeNewPassword"]>>;
      try {
        outcome = await client.completeNewPassword(request.newPassword);
      } catch (error) {
        throw safeAuthActionError(error, "completeNewPassword");
      }
      if (outcome !== "done") throw new Error(UNSUPPORTED_SIGN_IN_STEP_MESSAGE);

      return authenticatedResult();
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
