import { createHash } from "node:crypto";
import { DynamoDBClient, GetItemCommand, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import catalog from "../../../content/scoring/scenario-score-catalog.json" with { type: "json" };
import { readReport, storeScreenshot } from "./screenshot.js";

const REPOSITORY = "dimto13/ai-tutor-lab";
const MAX_ISSUES_PER_MINUTE = 10;
const scenarios = new Map(catalog.scenarios.map((scenario) => [scenario.id, scenario]));
const pending = { status: "pending", issueNumber: null, issueUrl: null };
const unavailable = { status: "unavailable", issueNumber: null, issueUrl: null };

function applicationOrigin(value = "https://trainlabs.net") {
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      url.pathname === "/" &&
      !url.search &&
      !url.hash
      ? url.origin
      : null;
  } catch {
    return null;
  }
}

function subject(identity) {
  if (!identity || typeof identity.sub !== "string" || !identity.sub)
    throw new Error("Unauthorized");
  const groups = identity.groups ?? identity.claims?.["cognito:groups"] ?? [];
  if (!Array.isArray(groups) || groups.some((group) => typeof group !== "string"))
    throw new Error("Unauthorized");
  const tenants = [
    ...new Set(
      groups.filter((group) => group.startsWith("tenant:")).map((group) => group.slice(7)),
    ),
  ];
  if (tenants.length > 1 || tenants.some((tenant) => !tenant)) throw new Error("Unauthorized");
  return { userId: identity.sub, tenantId: tenants[0] ?? `personal:${identity.sub}` };
}

function reference(number, marker) {
  return Number.isSafeInteger(number) && number > 0
    ? {
        status: "created",
        issueNumber: number,
        issueUrl: `https://github.com/${REPOSITORY}/issues/${number}`,
        reference: marker,
      }
    : null;
}

/** Only authored catalog values reach the public issue. No free text, identity or screenshot. */
export function publicFeedbackIssue(record, marker, origin = "https://trainlabs.net") {
  const base = applicationOrigin(origin);
  if (!base) throw new Error("Invalid feedback application origin");
  const scenario = scenarios.get(record.scenarioId?.S);
  const context = scenario
    ? `Szenario: ${scenario.id}\nModus: ${scenario.mode}`
    : "Szenario: nicht im veröffentlichten Katalog (Details nur in der geschützten Inbox)";
  return {
    title: `Tutor-Fehlermeldung${scenario ? `: ${scenario.id}` : ""}`,
    body: [
      "## Bestätigte Fehlermeldung",
      "Ein Nutzer hat eine Problemmeldung im Tutor ausdrücklich zum Versand bestätigt.",
      context,
      "Anzahl zugrunde liegender Meldungen: 1. Die Originalbeschreibung und technische Einzelheiten sind ausschließlich in der geschützten Beta-Inbox zugänglich. Dieses interne Issue enthält keine Nutzertexte oder Identitäten.",
      `Inbox-Zuordnung (nur für berechtigte Triage): ${marker}`,
      `Geschützte Diagnose mit Originalmeldung und gegebenenfalls Screenshot: ${base}/anmelden?meldungsreferenz=${encodeURIComponent(marker)}`,
      "## Triage",
      "Beschreibung in der geschützten Inbox prüfen, Fehler reproduzieren, dann priorisieren und zuordnen. Noch kein reproduzierter Defekt und keine automatische Implementierungsfreigabe.",
      `<!-- ${marker} -->`,
    ].join("\n\n"),
    labels: ["inbox", "epic: EP-12", "prio: should", "type: bug", "work:parked"],
    milestone: 3,
  };
}

export function createFeedbackIssueHandler({
  send,
  fetchImpl = fetch,
  env = process.env,
  now = Date.now,
}) {
  async function github(path, method = "GET", body) {
    const response = await fetchImpl(`https://api.github.com${path}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${env.FEEDBACK_GITHUB_TOKEN}`,
        "Content-Type": "application/json",
        "User-Agent": "trainlabs-feedback",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(6000),
      redirect: "error",
    });
    // A failed/ambiguous POST stays pending: never blindly create a second issue.
    if (!response.ok) {
      const error = new Error("GitHub delivery unavailable");
      // Only a definite rejection of the creation request permits another POST.
      error.creationRejected =
        method === "POST" &&
        path === `/repos/${REPOSITORY}/issues` &&
        [401, 403, 404, 422, 429].includes(response.status);
      throw error;
    }
    return response.json();
  }

  return async (event) => {
    const caller = subject(event?.identity);
    const operation = event?.info?.fieldName ?? event?.fieldName;
    const table = env.FEEDBACK_TABLE_NAME;
    if (operation === "readBetaFeedbackReport") {
      return readReport(
        {
          send,
          table,
          caller,
          now: now(),
          groups: event.identity.groups ?? event.identity.claims?.["cognito:groups"] ?? [],
        },
        event.arguments?.reference,
      );
    }
    const clientId = event?.arguments?.clientId;
    if (typeof clientId !== "string" || !clientId || clientId.length > 256)
      throw new Error("Invalid feedback reference");
    const b64 = (value) => Buffer.from(value).toString("base64");
    const id = ["feedback:v1", b64(caller.tenantId), b64(caller.userId), b64(clientId)].join(".");
    const key = { id: { S: id } };
    const { Item: record } = await send(
      new GetItemCommand({ TableName: table, Key: key, ConsistentRead: true }),
    );
    if (
      !record ||
      record.userId?.S !== caller.userId ||
      record.tenantId?.S !== caller.tenantId ||
      Number(record.expiresAtEpochSeconds?.N ?? 0) <= now() / 1000
    )
      throw new Error("Feedback unavailable");
    const marker = `feedback-ref:${createHash("sha256").update(id).digest("hex")}`;
    if (operation === "storeBetaFeedbackScreenshot")
      return storeScreenshot(
        { send, table, key, caller, marker, now: now() },
        event.arguments.dataUrl,
      );
    if (record.kind?.S !== "problem")
      return { status: "not_applicable", issueNumber: null, issueUrl: null };
    const existing = reference(Number(record.issueNumber?.N), marker);
    if (existing) return existing;
    if (!env.FEEDBACK_GITHUB_TOKEN) return unavailable;
    const appOrigin = applicationOrigin(env.FEEDBACK_APP_ORIGIN);
    // Reject bad deployment configuration before claiming or creating any issue.
    if (!appOrigin) return unavailable;

    const save = async (issue) => {
      const number = issue.number;
      if (!Number.isSafeInteger(issue.id) || issue.id < 1)
        throw new Error("Invalid GitHub issue id");
      // Reconciliation may encounter a successful prior parent write; verify before adding.
      const parentResponse = await fetchImpl(
        `https://api.github.com/repos/${REPOSITORY}/issues/${number}/parent`,
        {
          headers: {
            Authorization: `Bearer ${env.FEEDBACK_GITHUB_TOKEN}`,
            Accept: "application/vnd.github+json",
          },
          signal: AbortSignal.timeout(3000),
          redirect: "error",
        },
      );
      if (parentResponse.status === 404)
        await github(`/repos/${REPOSITORY}/issues/83/sub_issues`, "POST", {
          sub_issue_id: issue.id,
        });
      else if (!parentResponse.ok || (await parentResponse.json()).number !== 83)
        throw new Error("Issue parent unconfirmed");
      await send(
        new UpdateItemCommand({
          TableName: table,
          Key: key,
          UpdateExpression:
            "SET issueNumber = :number, issueState = :delivered, issueReference = :reference",
          ConditionExpression: "attribute_exists(id)",
          ExpressionAttributeValues: {
            ":number": { N: String(number) },
            ":delivered": { S: "delivered" },
            ":reference": { S: marker },
          },
        }),
      );
      return reference(number, marker);
    };

    if (record.issueState?.S === "creating") {
      try {
        const query = encodeURIComponent(`repo:${REPOSITORY} is:issue in:body "${marker}"`);
        const result = await github(`/search/issues?q=${query}&per_page=10`);
        const found = result.items?.find(
          (issue) =>
            !issue.pull_request &&
            issue.body?.includes(`<!-- ${marker} -->`) &&
            issue.html_url === `https://github.com/${REPOSITORY}/issues/${issue.number}` &&
            reference(issue.number, marker),
        );
        return found ? await save(found) : pending;
      } catch {
        return pending;
      }
    }

    try {
      // Atomic per-feedback claim prevents concurrent submissions and retry-created duplicates.
      await send(
        new UpdateItemCommand({
          TableName: table,
          Key: key,
          UpdateExpression: "SET issueState = :creating, issueReference = :reference",
          ConditionExpression: "attribute_exists(id) AND attribute_not_exists(issueState)",
          ExpressionAttributeValues: {
            ":creating": { S: "creating" },
            ":reference": { S: marker },
          },
        }),
      );
    } catch (error) {
      if (error?.name === "ConditionalCheckFailedException") return pending;
      throw error;
    }
    try {
      // A global persistent cap bounds public issue creation across users/tenants.
      await send(
        new UpdateItemCommand({
          TableName: env.FEEDBACK_ADMISSION_TABLE_NAME,
          Key: { id: { S: `github-feedback-admission:v1.${Math.floor(now() / 60000)}` } },
          UpdateExpression: "SET expiresAtEpochSeconds = :ttl ADD attemptCount :one",
          ConditionExpression: "attribute_not_exists(attemptCount) OR attemptCount < :max",
          ExpressionAttributeValues: {
            ":one": { N: "1" },
            ":max": { N: String(MAX_ISSUES_PER_MINUTE) },
            ":ttl": { N: String(Math.floor(now() / 1000) + 120) },
          },
        }),
      );
    } catch {
      // No POST was attempted; safely allow another attempt after the cap clears.
      await send(
        new UpdateItemCommand({
          TableName: table,
          Key: key,
          UpdateExpression: "REMOVE issueState",
          ConditionExpression: "issueState = :creating",
          ExpressionAttributeValues: { ":creating": { S: "creating" } },
        }),
      );
      return unavailable;
    }
    try {
      const issue = await github(
        `/repos/${REPOSITORY}/issues`,
        "POST",
        publicFeedbackIssue(record, marker, appOrigin),
      );
      const verified = reference(issue.number, marker);
      if (!verified || issue.html_url !== verified.issueUrl) return pending;
      return await save(issue);
    } catch (error) {
      if (error?.creationRejected) {
        await send(
          new UpdateItemCommand({
            TableName: table,
            Key: key,
            UpdateExpression: "REMOVE issueState",
            ConditionExpression: "issueState = :creating",
            ExpressionAttributeValues: { ":creating": { S: "creating" } },
          }),
        );
        return unavailable;
      }
      return pending;
    }
  };
}

const ddb = new DynamoDBClient({});
export const handler = createFeedbackIssueHandler({ send: (command) => ddb.send(command) });
