import { expect, test, type Page } from "@playwright/test";
import {
  formatEvidence,
  isBadRequest,
  isFailedOperation,
  isSuccessfulOperation,
  observeRequests,
} from "../helpers/request-evidence";

const APP = "https://app.example.test";
const APPSYNC = "https://fixture.appsync-api.eu-central-1.amazonaws.com/graphql";
const PROFILE_QUERY = "{ listMySkillProfiles { points } }";
const CORS = { "access-control-allow-origin": "*" };

async function postQuery(page: Page, query: string, operationName?: string): Promise<void> {
  const completed = page.waitForEvent("requestfinished", (request) => request.url() === APPSYNC);
  await page.evaluate(
    async ({ url, query, operationName }) => {
      const response = await fetch(url, {
        method: "POST",
        body: JSON.stringify({ query, operationName }),
      });
      await response.text();
    },
    { url: APPSYNC, query, operationName },
  );
  await completed;
}

test.beforeEach(async ({ page }) => {
  await page.route(APP + "/", (route) => route.fulfill({ contentType: "text/html", body: "" }));
  await page.goto(APP);
});

test("request evidence uses schema fields from the selected GraphQL operation", async ({
  page,
}) => {
  const requests = observeRequests(page, APP);
  await page.route(APPSYNC, (route) => route.fulfill({ headers: CORS, json: { data: {} } }));
  await postQuery(page, PROFILE_QUERY);
  await postQuery(
    page,
    `query Unselected { listMyScenarioRuns { id } }
     query NamedProfile($input: Input = {label: "variable data"}) {
       ...Profile
       ... on Query { otherAlias: listMyScoreEvents { id } }
     }
     fragment Profile on Query { myAlias: listMySkillProfiles { points } }`,
    "NamedProfile",
  );

  const evidence = await requests.settled();
  expect(evidence.filter(isSuccessfulOperation).map((entry) => entry.operations)).toEqual([
    ["listMySkillProfiles"],
    ["listMySkillProfiles", "listMyScoreEvents"],
  ]);
});

test("Code evidence keeps known diagnostics and omits arbitrary message data and errorInfo", async ({
  page,
}) => {
  const requests = observeRequests(page, APP);
  await page.route(APPSYNC, (route) =>
    route.fulfill({
      headers: CORS,
      json: {
        errors: [
          {
            errorType: "Code",
            message:
              "Runtime Error: SkillProfileScopeError in TECHNOLOGY_SCENARIOS for Example Name",
            errorInfo: { token: "secret123", label: "TypeError" },
          },
        ],
      },
    }),
  );
  await postQuery(page, PROFILE_QUERY);

  const evidence = await requests.settled();
  expect(evidence.filter(isFailedOperation).map((entry) => entry.errorTypes)).toEqual([
    ["Code: Runtime Error SkillProfileScopeError TECHNOLOGY_SCENARIOS"],
  ]);
  expect(formatEvidence(evidence)).not.toMatch(/Example Name|secret123|errorInfo|TypeError/);
});

test("an aborted read is neither success nor failure and retains its starting phase", async ({
  page,
}) => {
  const requests = observeRequests(page, APP);
  requests.setPhase("before-reload");
  await page.route(
    APPSYNC,
    (route) => {
      requests.setPhase("reload");
      return route.abort("aborted");
    },
    { times: 1 },
  );
  const aborted = page.waitForEvent("requestfailed", (request) => request.url() === APPSYNC);
  await page.evaluate((url) => fetch(url, { method: "POST" }).catch(() => undefined), APPSYNC);
  await aborted;
  expect(await requests.settled()).toMatchObject([
    { phase: "before-reload", outcome: "aborted", status: null, errorTypes: ["RequestAborted"] },
  ]);

  await page.route(APPSYNC, (route) => route.fulfill({ headers: CORS, json: { data: {} } }));
  await page.reload();
  await postQuery(page, PROFILE_QUERY);
  const evidence = await requests.settled();
  expect(evidence.filter(isFailedOperation)).toEqual([]);
  expect(evidence.filter(isSuccessfulOperation).map((entry) => entry.phase)).toEqual(["reload"]);
});

test("request evidence preserves network failure, invalid JSON and HTTP 400", async ({ page }) => {
  const requests = observeRequests(page, APP);
  await page.route(APPSYNC, (route) => route.abort("connectionreset"), { times: 1 });
  const failed = page.waitForEvent("requestfailed", (request) => request.url() === APPSYNC);
  await page.evaluate(
    ({ url, query }) =>
      fetch(url, { method: "POST", body: JSON.stringify({ query }) }).catch(() => undefined),
    { url: APPSYNC, query: PROFILE_QUERY },
  );
  await failed;

  await page.route(APPSYNC, (route) => route.fulfill({ headers: CORS, body: "unreadable" }), {
    times: 1,
  });
  await postQuery(page, PROFILE_QUERY);
  await page.route(APPSYNC, (route) => route.fulfill({ headers: CORS, status: 400, json: {} }));
  await postQuery(page, PROFILE_QUERY);

  const evidence = await requests.settled();
  expect(evidence.filter(isFailedOperation)).toMatchObject([
    { operations: ["listMySkillProfiles"], status: null, errorTypes: ["NetworkFailure"] },
    { operations: ["listMySkillProfiles"], status: 200, errorTypes: ["UnreadableResponse"] },
    { operations: ["listMySkillProfiles"], status: 400 },
  ]);
  expect(evidence.filter(isBadRequest)).toHaveLength(1);
});

test("losing a response body cannot prove a successful profile read or hide HTTP 400", async ({
  page,
}) => {
  const requests = observeRequests(page, APP);
  page.on("response", (response) => {
    if (response.url() === APPSYNC) {
      // Simulate Chromium discarding the body before Playwright can retrieve it.
      response.text = async () => {
        throw new Error("Response body no longer available");
      };
    }
  });
  await page.route(APPSYNC, (route) => route.fulfill({ headers: CORS, json: { data: {} } }), {
    times: 1,
  });
  await postQuery(page, PROFILE_QUERY);
  const [unavailable] = await requests.settled();
  expect(unavailable).toMatchObject({ status: 200, outcome: "body-unavailable" });
  expect(isSuccessfulOperation(unavailable!)).toBe(false);
  expect(isFailedOperation(unavailable!)).toBe(false);

  await page.route(APPSYNC, (route) => route.fulfill({ headers: CORS, status: 400, json: {} }));
  await postQuery(page, PROFILE_QUERY);
  const evidence = await requests.settled();
  expect(evidence.filter(isFailedOperation)).toMatchObject([
    { status: 400, errorTypes: ["BodyUnavailable"] },
  ]);
  expect(evidence.filter(isBadRequest)).toHaveLength(1);
});

test("AppSync classifies gateway errors and rejects HTTP 200 without GraphQL data", async ({
  page,
}) => {
  const requests = observeRequests(page, APP);
  await page.route(
    APPSYNC,
    (route) =>
      route.fulfill({ headers: CORS, status: 403, json: { message: "private gateway detail" } }),
    { times: 1 },
  );
  await postQuery(page, PROFILE_QUERY);
  await page.route(APPSYNC, (route) =>
    route.fulfill({ headers: CORS, json: { message: "not a GraphQL result" } }),
  );
  await postQuery(page, PROFILE_QUERY);

  const evidence = await requests.settled();
  expect(evidence.filter(isSuccessfulOperation)).toEqual([]);
  expect(evidence.filter(isFailedOperation)).toMatchObject([
    { status: 403, errorTypes: ["Http403"] },
    { status: 200, errorTypes: ["InvalidGraphQlResponse"] },
  ]);
  expect(formatEvidence(evidence)).not.toContain("private gateway detail");
});

test("Cognito distinguishes an unavailable body from unreadable JSON", async ({ page }) => {
  const cognito = "https://cognito-idp.eu-central-1.amazonaws.com/";
  const requests = observeRequests(page, APP);

  await page.route(cognito, (route) =>
    route.fulfill({ headers: CORS, status: 400, body: "invalid" }),
  );
  async function sendCognitoRequest() {
    const finished = page.waitForEvent("requestfinished", (request) => request.url() === cognito);
    await page.evaluate(async (url) => {
      const response = await fetch(url, { method: "POST" });
      await response.text();
    }, cognito);
    await finished;
  }
  await sendCognitoRequest();
  page.once("response", (response) => {
    if (response.url() === cognito) {
      // The protocol can no longer read the already received response body.
      response.text = async () => {
        throw new Error("Response body no longer available");
      };
    }
  });
  await sendCognitoRequest();

  const evidence = await requests.settled();
  expect(evidence.filter(isFailedOperation)).toMatchObject([
    { endpoint: "cognito", status: 400, outcome: "response", errorTypes: ["UnreadableResponse"] },
    {
      endpoint: "cognito",
      status: 400,
      outcome: "body-unavailable",
      errorTypes: ["BodyUnavailable"],
    },
  ]);
  expect(evidence.filter(isBadRequest)).toHaveLength(2);
});
