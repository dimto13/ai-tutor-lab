import type { Page, Request, Response } from "@playwright/test";

/**
 * #633: The live dashboard and the guided completion showed "Kompetenzprofil konnte nicht geladen
 * werden" while the browser reported three HTTP 400 responses without naming a request. This
 * observer names them and keeps nothing a test log must not contain: endpoint class, operation,
 * HTTP status and error types. It never stores URLs with query strings, headers, request bodies,
 * tokens or response data. Cognito bodies are read only for failed responses, which carry no
 * tokens; Cognito request bodies, which carry passwords, are never read.
 */

export type EndpointClass = "appsync" | "cognito" | "app" | "other";

export interface RequestEvidence {
  phase: string;
  endpoint: EndpointClass;
  operation: string;
  status: number;
  errorTypes: string[];
}

export interface RequestObserver {
  setPhase(phase: string): void;
  settled(): Promise<RequestEvidence[]>;
}

// Leading fragments of AppSync messages that name only schema elements. Everything after them can
// echo variable values and is dropped.
const SAFE_MESSAGE_CLASSES = [
  /^Validation error of type \w+/,
  /^Variable '\w+' has (?:an invalid value|coerced Null value for NonNull type)/,
  /^Not Authorized to access \w+ on type \w+/,
] as const;

function messageClass(message: unknown): string {
  if (typeof message !== "string") return "UnknownError";
  for (const pattern of SAFE_MESSAGE_CLASSES) {
    const match = message.match(pattern);
    if (match) return match[0];
  }
  return "UnclassifiedError";
}

// AppSync reports a failing APPSYNC_JS resolver as errorType "Code"; without its message a red run
// cannot say which construct failed. The runtime message describes code, but it is still redacted
// and capped so that no value read by the resolver can reach the log.
function codeErrorMessage(message: unknown): string {
  if (typeof message !== "string") return "no message";
  return message
    .replace(/[^\s@]+@[^\s@]+/g, "<redacted>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<redacted>")
    .replace(/[A-Za-z0-9+/=_-]{20,}/g, "<redacted>")
    .replace(/\d{6,}/g, "<redacted>")
    .slice(0, 200);
}

function endpointClass(url: URL, appOrigin: string): EndpointClass {
  if (url.origin === appOrigin) return "app";
  if (/\.appsync-api\.[a-z0-9-]+\.amazonaws\.com$/.test(url.hostname)) return "appsync";
  if (/^cognito-idp\.[a-z0-9-]+\.amazonaws\.com$/.test(url.hostname)) return "cognito";
  return "other";
}

function graphQlOperation(request: Request): string {
  let query = "";
  try {
    const body = request.postDataJSON() as { query?: unknown } | null;
    if (typeof body?.query === "string") query = body.query;
  } catch {
    return "unreadable";
  }
  const named = query.match(/\b(?:query|mutation|subscription)\s+(\w+)/);
  if (named) return named[1]!;
  const field = query.match(/\{\s*(\w+)/);
  return field ? field[1]! : "unknown";
}

async function graphQlErrorTypes(response: Response): Promise<string[]> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return ["UnreadableResponse"];
  }
  const errors =
    typeof body === "object" && body !== null ? Reflect.get(body, "errors") : undefined;
  if (!Array.isArray(errors)) return [];
  return errors.map((error: unknown) => {
    if (typeof error !== "object" || error === null) return "UnknownError";
    const errorType = Reflect.get(error, "errorType");
    if (errorType === "Code") {
      const errorInfo = Reflect.get(error, "errorInfo");
      const detail =
        errorInfo === undefined || errorInfo === null
          ? ""
          : ` (${codeErrorMessage(JSON.stringify(errorInfo))})`;
      return `Code: ${codeErrorMessage(Reflect.get(error, "message"))}${detail}`;
    }
    return typeof errorType === "string" && errorType.length > 0
      ? errorType
      : messageClass(Reflect.get(error, "message"));
  });
}

function cognitoOperation(request: Request): string {
  const target = request.headers()["x-amz-target"] ?? "";
  return target.split(".").pop() || "unknown";
}

async function cognitoErrorTypes(response: Response): Promise<string[]> {
  try {
    const body = (await response.json()) as { __type?: unknown };
    return typeof body.__type === "string" ? [body.__type.split("#").pop()!] : [];
  } catch {
    return ["UnreadableResponse"];
  }
}

async function describeResponse(
  response: Response,
  phase: string,
  appOrigin: string,
): Promise<RequestEvidence | null> {
  let url: URL;
  try {
    url = new URL(response.url());
  } catch {
    return null;
  }
  const request = response.request();
  const status = response.status();
  const endpoint = endpointClass(url, appOrigin);

  // Every GraphQL response is kept, successful ones too: AppSync reports resolver errors with
  // HTTP 200, and a test must be able to show that a profile read happened and succeeded.
  if (endpoint === "appsync") {
    if (request.method() !== "POST") return null;
    return {
      phase,
      endpoint,
      operation: graphQlOperation(request),
      status,
      errorTypes: await graphQlErrorTypes(response),
    };
  }
  if (status < 400) return null;
  if (endpoint === "cognito") {
    return {
      phase,
      endpoint,
      operation: cognitoOperation(request),
      status,
      errorTypes: await cognitoErrorTypes(response),
    };
  }
  return {
    phase,
    endpoint,
    operation: `${request.method()} ${endpoint === "app" ? url.pathname : url.hostname}`,
    status,
    errorTypes: [],
  };
}

export function observeRequests(page: Page, appOrigin: string): RequestObserver {
  let phase = "start";
  const pending: Promise<RequestEvidence | null>[] = [];
  page.on("response", (response) => {
    pending.push(describeResponse(response, phase, appOrigin));
  });

  return {
    setPhase(next) {
      phase = next;
    },
    async settled() {
      // Responses can arrive while earlier ones are still being read.
      let seen = -1;
      while (seen !== pending.length) {
        seen = pending.length;
        await Promise.all(pending.slice());
      }
      const evidence = await Promise.all(pending);
      return evidence.filter((entry): entry is RequestEvidence => entry !== null);
    },
  };
}

export function isBadRequest(entry: RequestEvidence): boolean {
  return entry.status === 400;
}

export function isFailedOperation(entry: RequestEvidence): boolean {
  return entry.status !== 200 || entry.errorTypes.length > 0;
}

export function formatEvidence(evidence: readonly RequestEvidence[]): string {
  const failures = evidence.filter(isFailedOperation);
  const succeeded = [
    ...new Set(
      evidence
        .filter((entry) => entry.endpoint === "appsync" && !isFailedOperation(entry))
        .map((entry) => entry.operation),
    ),
  ];
  const succeededLine = `Successful AppSync operations: ${succeeded.join(", ") || "-"}`;
  if (failures.length === 0) return `Request evidence: no failed requests. ${succeededLine}`;
  return [
    succeededLine,
    "Request evidence (phase | endpoint | operation | status | error types):",
    ...failures.map(
      (entry) =>
        `${entry.phase} | ${entry.endpoint} | ${entry.operation} | ${entry.status} | ${
          entry.errorTypes.join(", ") || "-"
        }`,
    ),
  ].join("\n");
}
