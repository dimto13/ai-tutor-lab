import { a } from "@aws-amplify/backend";
import { feedbackIssue } from "../functions/feedback-issue/resource.ts";
import { accountDeletion } from "../functions/account-deletion/resource.ts";

/**
 * Beta feedback persistence is intentionally exposed only through the custom
 * operations below. Raw model CRUD stays disabled so tenant/user authority is
 * always derived by the server-side resolvers rather than client fields.
 */
export const betaFeedbackSchema = {
  BetaFeedback: a
    .model({
      clientId: a.string().required(),
      issueState: a.string(),
      issueReference: a.string(),
      issueNumber: a.integer(),
      screenshotPng: a.string(),
      screenshotHash: a.string(),
      screenshotWidth: a.integer(),
      screenshotHeight: a.integer(),
      tenantId: a.string().required(),
      userId: a.string().required(),
      ownerKey: a.string().required(),
      source: a.string().required(),
      kind: a.string().required(),
      text: a.string().required(),
      scenarioId: a.string().required(),
      stepId: a.string(),
      mode: a.string().required(),
      runtimeAdapterId: a.string(),
      appVersion: a.string().required(),
      commit: a.string().required(),
      clientTimestamp: a.string().required(),
      receivedAt: a.float().required(),
      expiresAtEpochSeconds: a.float().required(),
    })
    .secondaryIndexes((index) => [
      index("tenantId").sortKeys(["receivedAt"]).name("betaFeedbackByTenantTime"),
      index("issueReference").name("betaFeedbackByReference"),
    ])
    .authorization((allow) => [allow.authenticated()])
    .disableOperations(["queries", "mutations", "subscriptions"]),

  BetaFeedbackAdmission: a
    .model({
      tenantId: a.string().required(),
      userId: a.string().required(),
      recordType: a.string().required(),
      attemptCount: a.integer().required(),
      expiresAtEpochSeconds: a.float().required(),
    })
    .authorization((allow) => [allow.authenticated()])
    .disableOperations(["queries", "mutations", "subscriptions"]),

  BetaFeedbackIngestResult: a.customType({
    accepted: a.boolean().required(),
    duplicate: a.boolean().required(),
  }),

  BetaFeedbackEnvelope: a.customType({
    id: a.id().required(),
    issueReference: a.string(),
    issueNumber: a.integer(),
    clientId: a.string().required(),
    tenantId: a.string().required(),
    userId: a.string().required(),
    source: a.string().required(),
    kind: a.string().required(),
    text: a.string().required(),
    scenarioId: a.string().required(),
    stepId: a.string(),
    mode: a.string().required(),
    runtimeAdapterId: a.string(),
    appVersion: a.string().required(),
    commit: a.string().required(),
    clientTimestamp: a.string().required(),
    receivedAt: a.float().required(),
  }),

  submitBetaFeedback: a
    .mutation()
    .arguments({ input: a.json().required() })
    .returns(a.ref("BetaFeedbackIngestResult"))
    .authorization((allow) => [allow.authenticated()])
    .handler([
      a.handler.custom({
        dataSource: a.ref("TenantTelemetryPolicy"),
        entry: "./telemetry-load-policy-for-write.js",
      }),
      a.handler.custom({
        dataSource: a.ref("BetaFeedbackAdmission"),
        entry: "./admit-beta-feedback.js",
      }),
      a.handler.custom({
        dataSource: a.ref("BetaFeedback"),
        entry: "./save-beta-feedback.js",
      }),
    ]),

  BetaFeedbackIssueResult: a.customType({
    status: a.string().required(),
    reference: a.string(),
    issueNumber: a.integer(),
    issueUrl: a.string(),
  }),

  createBetaFeedbackIssue: a
    .mutation()
    .arguments({ clientId: a.string().required() })
    .returns(a.ref("BetaFeedbackIssueResult"))
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(feedbackIssue)),

  storeBetaFeedbackScreenshot: a
    .mutation()
    .arguments({ clientId: a.string().required(), dataUrl: a.string().required() })
    .returns(a.boolean())
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(feedbackIssue)),

  BetaFeedbackReport: a.customType({
    reference: a.string().required(),
    text: a.string().required(),
    scenarioId: a.string().required(),
    mode: a.string().required(),
    screenshotDataUrl: a.string(),
  }),

  readBetaFeedbackReport: a
    .query()
    .arguments({ reference: a.string().required() })
    .returns(a.ref("BetaFeedbackReport"))
    .authorization((allow) => [allow.groups(["role:owner", "role:tenant_admin"])])
    .handler(a.handler.function(feedbackIssue)),

  listBetaFeedback: a
    .query()
    .arguments({ limit: a.integer() })
    .returns(a.ref("BetaFeedbackEnvelope").array())
    .authorization((allow) => [allow.groups(["role:owner", "role:tenant_admin"])])
    .handler(
      a.handler.custom({
        dataSource: a.ref("BetaFeedback"),
        entry: "./list-beta-feedback.js",
      }),
    ),

  exportBetaFeedbackCsv: a
    .query()
    .arguments({ limit: a.integer() })
    .returns(a.string())
    .authorization((allow) => [allow.groups(["role:owner", "role:tenant_admin"])])
    .handler([
      a.handler.custom({
        dataSource: a.ref("BetaFeedback"),
        entry: "./list-beta-feedback.js",
      }),
      a.handler.custom({
        entry: "./export-beta-feedback-csv.js",
      }),
    ]),

  deleteMyAccount: a
    .mutation()
    .returns(a.boolean())
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(accountDeletion)),
} as const;
