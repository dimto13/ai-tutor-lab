import type { Page, Request, Response } from "@playwright/test";
import { getOperationAST, Kind, parse, type SelectionSetNode } from "graphql";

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
  operations: string[];
  status: number | null;
  outcome: "response" | "aborted" | "network-failure" | "body-unavailable";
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

// AppSync reports resolver runtime errors as "Code". Only known diagnostic text may survive:
// messages and errorInfo can contain values read by the resolver.
const SAFE_CODE_DETAILS =
  /\b(?:Runtime Error|ReferenceError|TypeError|SyntaxError|RangeError|TenantMembershipError|SkillProfile(?:Scope|EvidenceWindow|Evidence|Pipeline)Error|TECHNOLOGY_SCENARIOS)\b/g;

function codeErrorMessage(message: unknown): string {
  if (typeof message !== "string") return "no message";
  return [...new Set(message.match(SAFE_CODE_DETAILS))].join(" ") || "<redacted>";
}

function endpointClass(url: URL, appOrigin: string): EndpointClass {
  if (url.origin === appOrigin) return "app";
  if (/\.appsync-api\.[a-z0-9-]+\.amazonaws\.com$/.test(url.hostname)) return "appsync";
  if (/^cognito-idp\.[a-z0-9-]+\.amazonaws\.com$/.test(url.hostname)) return "cognito";
  return "other";
}

function graphQlOperations(request: Request): string[] {
  try {
    const body = request.postDataJSON() as { query?: unknown; operationName?: unknown } | null;
    if (typeof body?.query !== "string") return ["unknown"];
    const document = parse(body.query, { noLocation: true });
    const name = typeof body.operationName === "string" ? body.operationName : undefined;
    const operation = getOperationAST(document, name);
    if (!operation) return ["unknown"];

    const fragments = new Map<string, SelectionSetNode>();
    for (const definition of document.definitions) {
      if (definition.kind === Kind.FRAGMENT_DEFINITION) {
        fragments.set(definition.name.value, definition.selectionSet);
      }
    }

    const fields = new Set<string>();
    const visited = new Set<string>();
    function collect({ selections }: SelectionSetNode) {
      for (const selection of selections) {
        if (selection.kind === Kind.FIELD) {
          fields.add(selection.name.value);
        } else if (selection.kind === Kind.INLINE_FRAGMENT) {
          collect(selection.selectionSet);
        } else {
          const fragment = selection.name.value;
          const selectionSet = fragments.get(fragment);
          if (selectionSet && !visited.has(fragment)) {
            visited.add(fragment);
            collect(selectionSet);
          }
        }
      }
    }
    collect(operation.selectionSet);
    return fields.size ? [...fields] : ["unknown"];
  } catch {
    return ["unreadable"];
  }
}

async function responseErrorTypes(
  response: Response,
  classify: (body: unknown) => string[],
): Promise<string[] | null> {
  let text: string;
  try {
    text = await response.text();
  } catch {
    // Chromium can discard a finished request's body on navigation before Playwright reads it.
    return null;
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return ["UnreadableResponse"];
  }
  return classify(body);
}

function graphQlErrorTypes(body: unknown, status: number): string[] {
  const result = body as { errors?: unknown; data?: unknown } | null;
  const errors = result?.errors;
  if (!Array.isArray(errors) || errors.length === 0) {
    if (status >= 400) return [`Http${status}`];
    const data = result?.data;
    const validData = typeof data === "object" && data !== null && !Array.isArray(data);
    return validData && (errors === undefined || Array.isArray(errors))
      ? []
      : ["InvalidGraphQlResponse"];
  }
  return errors.map((error: unknown) => {
    if (typeof error !== "object" || error === null) return "UnknownError";
    const errorType = Reflect.get(error, "errorType");
    if (errorType === "Code") {
      return `Code: ${codeErrorMessage(Reflect.get(error, "message"))}`;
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

function cognitoErrorTypes(body: unknown): string[] {
  const type = (body as { __type?: unknown } | null)?.__type;
  return typeof type === "string" ? [type.split("#").pop()!] : [];
}

async function describeRequest(
  request: Request,
  response: Response | undefined,
  phase: string,
  appOrigin: string,
): Promise<RequestEvidence | null> {
  const url = URL.parse(request.url());
  if (!url) return null;
  const endpoint = endpointClass(url, appOrigin);
  const status = response?.status() ?? null;
  const failure = request.failure();
  const graphQl = endpoint === "appsync" && request.method() === "POST";
  if (!failure && !graphQl && (status === null || status < 400)) return null;

  const operations = graphQl
    ? graphQlOperations(request)
    : [
        endpoint === "cognito"
          ? cognitoOperation(request)
          : `${request.method()} ${endpoint === "app" ? url.pathname : url.hostname}`,
      ];
  if (failure) {
    // The cloud suite runs Chromium, which uses this code for navigation and other cancellations.
    const aborted = failure.errorText === "net::ERR_ABORTED";
    return {
      phase,
      endpoint,
      operations,
      status,
      outcome: aborted ? "aborted" : "network-failure",
      errorTypes: [aborted ? "RequestAborted" : "NetworkFailure"],
    };
  }
  if (!response) return null;

  const errorTypes = graphQl
    ? await responseErrorTypes(response, (body) => graphQlErrorTypes(body, response.status()))
    : endpoint === "cognito"
      ? await responseErrorTypes(response, cognitoErrorTypes)
      : [];
  return {
    phase,
    endpoint,
    operations,
    status,
    outcome: errorTypes === null ? "body-unavailable" : "response",
    errorTypes: errorTypes ?? ["BodyUnavailable"],
  };
}

export function observeRequests(page: Page, appOrigin: string): RequestObserver {
  let phase = "start";
  const pending: Promise<RequestEvidence | null>[] = [];
  const phases = new WeakMap<Request, string>();
  const responses = new WeakMap<Request, Response>();
  page.on("request", (request) => phases.set(request, phase));
  page.on("response", (response) => responses.set(response.request(), response));

  // Both are terminal events. A request aborted after its headers keeps the HTTP status, and
  // an aborted body is never read as JSON.
  function record(request: Request) {
    pending.push(
      describeRequest(request, responses.get(request), phases.get(request) ?? phase, appOrigin),
    );
  }
  page.on("requestfinished", record);
  page.on("requestfailed", record);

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
  if (entry.status !== null && entry.status >= 400) return true;
  if (entry.outcome === "aborted" || entry.outcome === "body-unavailable") return false;
  return entry.status !== 200 || entry.errorTypes.length > 0;
}

export function isSuccessfulOperation(entry: RequestEvidence): boolean {
  return entry.outcome === "response" && !isFailedOperation(entry);
}

export function formatEvidence(evidence: readonly RequestEvidence[]): string {
  const diagnostics = evidence.filter((entry) => !isSuccessfulOperation(entry));
  const succeeded = [
    ...new Set(
      evidence
        .filter((entry) => entry.endpoint === "appsync" && isSuccessfulOperation(entry))
        .flatMap((entry) => entry.operations),
    ),
  ];
  const succeededLine = `Successful AppSync operations: ${succeeded.join(", ") || "-"}`;
  if (diagnostics.length === 0) return `Request evidence: no failed requests. ${succeededLine}`;
  return [
    succeededLine,
    "Request evidence (phase | endpoint | operation | status | error types):",
    ...diagnostics.map(
      (entry) =>
        `${entry.phase} | ${entry.endpoint} | ${entry.operations.join(", ")} | ${entry.status ?? "-"} | ${
          entry.errorTypes.join(", ") || "-"
        }`,
    ),
  ].join("\n");
}
