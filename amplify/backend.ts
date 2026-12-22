import { defineBackend } from "@aws-amplify/backend";
import { Stack } from "aws-cdk-lib";
import { AttributeType, BillingMode, StreamViewType, Table } from "aws-cdk-lib/aws-dynamodb";
import { PolicyStatement } from "aws-cdk-lib/aws-iam";
import { EventSourceMapping, FunctionUrlAuthType, StartingPosition } from "aws-cdk-lib/aws-lambda";
import { LogRetention, RetentionDays } from "aws-cdk-lib/aws-logs";
import { auth } from "./auth/resource";
import { data } from "./data/resource";
import { feedbackIssue } from "./functions/feedback-issue/resource";
import { accountDeletion } from "./functions/account-deletion/resource";
import { runtimeIncidentReporter } from "./functions/runtime-incident-reporter/resource";
import { telemetryAggregateProjector } from "./functions/telemetry-aggregate-projector/resource";
import { telemetryDeletionWorker } from "./functions/telemetry-deletion-worker/resource";
import { tutorRelay } from "./functions/tutor-relay/resource";
import { userDataExport } from "./functions/user-data-export/resource";

function requiredResource<T>(resource: T | undefined, name: string): T {
  if (resource === undefined) throw new Error(`Missing generated backend resource: ${name}`);
  return resource;
}

export const backend = defineBackend({
  auth,
  data,
  accountDeletion,
  feedbackIssue,
  runtimeIncidentReporter,
  telemetryAggregateProjector,
  telemetryDeletionWorker,
  tutorRelay,
  userDataExport,
});

const { cfnIdentityPool, cfnUserPool } = backend.auth.resources.cfnResources;
cfnIdentityPool.allowUnauthenticatedIdentities = false;

// #648: Password generators often omit symbols, so symbols are allowed but not required. All other
// Amplify defaults stay. Keep apps/web/src/auth/passwordPolicy.ts in sync with this policy.
cfnUserPool.addPropertyOverride("Policies.PasswordPolicy.RequireSymbols", false);

// Closed-beta privacy baseline (#508): apply 30-day retention to every Lambda log group currently
// managed by this backend. LogRetention updates the policy of an existing group (or waits for Lambda
// to create it) instead of trying to take CloudFormation ownership of an already-created group.
for (const [name, backendFunction] of [
  ["accountDeletion", backend.accountDeletion],
  ["feedbackIssue", backend.feedbackIssue],
  ["runtimeIncidentReporter", backend.runtimeIncidentReporter],
  ["telemetryAggregateProjector", backend.telemetryAggregateProjector],
  ["telemetryDeletionWorker", backend.telemetryDeletionWorker],
  ["tutorRelay", backend.tutorRelay],
  ["userDataExport", backend.userDataExport],
] as const) {
  const lambda = backendFunction.resources.lambda;
  new LogRetention(Stack.of(lambda), `${name}LogRetention`, {
    logGroupName: `/aws/lambda/${lambda.functionName}`,
    retention: RetentionDays.ONE_MONTH,
  });
}

const { amplifyDynamoDbTables } = backend.data.resources.cfnResources;
const rawTelemetryCfnTable = requiredResource(
  amplifyDynamoDbTables["TrainingTelemetryEvent"],
  "TrainingTelemetryEvent CfnTable",
);
const deletionPointerCfnTable = requiredResource(
  amplifyDynamoDbTables["TrainingTelemetryDeletionPointer"],
  "TrainingTelemetryDeletionPointer CfnTable",
);
const projectionReceiptCfnTable = requiredResource(
  amplifyDynamoDbTables["TrainingTelemetryProjectionReceipt"],
  "TrainingTelemetryProjectionReceipt CfnTable",
);
const betaFeedbackCfnTable = requiredResource(
  amplifyDynamoDbTables["BetaFeedback"],
  "BetaFeedback CfnTable",
);
const betaFeedbackAdmissionCfnTable = requiredResource(
  amplifyDynamoDbTables["BetaFeedbackAdmission"],
  "BetaFeedbackAdmission CfnTable",
);
rawTelemetryCfnTable.streamSpecification = {
  streamViewType: StreamViewType.NEW_IMAGE,
};
for (const table of [
  rawTelemetryCfnTable,
  deletionPointerCfnTable,
  projectionReceiptCfnTable,
  betaFeedbackCfnTable,
  betaFeedbackAdmissionCfnTable,
]) {
  table.timeToLiveAttribute = {
    attributeName: "expiresAtEpochSeconds",
    enabled: true,
  };
}

const rawTelemetryTable = requiredResource(
  backend.data.resources.tables["TrainingTelemetryEvent"],
  "TrainingTelemetryEvent table",
);
const deletionPointerTable = requiredResource(
  backend.data.resources.tables["TrainingTelemetryDeletionPointer"],
  "TrainingTelemetryDeletionPointer table",
);
const aggregateTable = requiredResource(
  backend.data.resources.tables["TrainingTelemetryAggregate"],
  "TrainingTelemetryAggregate table",
);
const projectionReceiptTable = requiredResource(
  backend.data.resources.tables["TrainingTelemetryProjectionReceipt"],
  "TrainingTelemetryProjectionReceipt table",
);
const rawTelemetryStreamArn = requiredResource(
  rawTelemetryTable.tableStreamArn,
  "TrainingTelemetryEvent stream ARN",
);
const projectorLambda = backend.telemetryAggregateProjector.resources.lambda;
const deletionLambda = backend.telemetryDeletionWorker.resources.lambda;
const userDataExportLambda = backend.userDataExport.resources.lambda;
const accountDeletionLambda = backend.accountDeletion.resources.lambda;
const incidentLambda = backend.runtimeIncidentReporter.resources.lambda;

const runtimeIncidentTable = new Table(backend.data.stack, "RuntimeIncidentAggregate", {
  partitionKey: { name: "fingerprint", type: AttributeType.STRING },
  billingMode: BillingMode.PAY_PER_REQUEST,
});
runtimeIncidentTable.grantReadWriteData(incidentLambda);
backend.runtimeIncidentReporter.addEnvironment(
  "RUNTIME_INCIDENT_TABLE_NAME",
  runtimeIncidentTable.tableName,
);
// Repository is an explicit allowlist. The token is injected only into this server-side function
// by deployment configuration and must carry issues:write for this repository only.
backend.runtimeIncidentReporter.addEnvironment(
  "RUNTIME_INCIDENT_GITHUB_REPOSITORY",
  "dimto13/ai-tutor-lab",
);

const feedbackIssueLambda = backend.feedbackIssue.resources.lambda;
const feedbackTable = requiredResource(
  backend.data.resources.tables["BetaFeedback"],
  "BetaFeedback table",
);
const feedbackAdmissionTable = requiredResource(
  backend.data.resources.tables["BetaFeedbackAdmission"],
  "BetaFeedbackAdmission table",
);
feedbackTable.grantReadWriteData(feedbackIssueLambda);
feedbackTable.grantReadWriteData(accountDeletionLambda);
backend.accountDeletion.addEnvironment("BETA_FEEDBACK_TABLE_NAME", feedbackTable.tableName);
feedbackAdmissionTable.grantWriteData(feedbackIssueLambda);
backend.feedbackIssue.addEnvironment("FEEDBACK_TABLE_NAME", feedbackTable.tableName);
backend.feedbackIssue.addEnvironment(
  "FEEDBACK_ADMISSION_TABLE_NAME",
  feedbackAdmissionTable.tableName,
);

aggregateTable.grantReadWriteData(projectorLambda);
projectionReceiptTable.grantReadWriteData(projectorLambda);
rawTelemetryTable.grantStreamRead(projectorLambda);
backend.telemetryAggregateProjector.addEnvironment(
  "TELEMETRY_AGGREGATE_TABLE_NAME",
  aggregateTable.tableName,
);
backend.telemetryAggregateProjector.addEnvironment(
  "TELEMETRY_PROJECTION_RECEIPT_TABLE_NAME",
  projectionReceiptTable.tableName,
);

rawTelemetryTable.grantReadWriteData(deletionLambda);
deletionPointerTable.grantReadWriteData(deletionLambda);
backend.telemetryDeletionWorker.addEnvironment(
  "TELEMETRY_RAW_EVENT_TABLE_NAME",
  rawTelemetryTable.tableName,
);
backend.telemetryDeletionWorker.addEnvironment(
  "TELEMETRY_DELETION_POINTER_TABLE_NAME",
  deletionPointerTable.tableName,
);

const personalTables = [
  ["USER_PROFILE_TABLE_NAME", "UserProfile"],
  ["USER_PREFERENCES_TABLE_NAME", "UserPreferences"],
  ["TRAINING_SESSION_TABLE_NAME", "TrainingSession"],
  ["STEP_STATE_TABLE_NAME", "StepState"],
  ["RUNTIME_SNAPSHOT_TABLE_NAME", "RuntimeSnapshot"],
  ["HINT_USAGE_TABLE_NAME", "HintUsage"],
  ["ATTEMPT_TABLE_NAME", "Attempt"],
  ["SCENARIO_RUN_TABLE_NAME", "ScenarioRun"],
  ["SCORE_EVENT_TABLE_NAME", "ScoreEvent"],
  ["SKILL_PROFILE_TABLE_NAME", "SkillProfile"],
  ["ATTESTATION_TABLE_NAME", "Attestation"],
] as const;

for (const [environmentName, modelName] of personalTables) {
  const table = requiredResource(backend.data.resources.tables[modelName], `${modelName} table`);
  table.grantReadData(userDataExportLambda);
  backend.userDataExport.addEnvironment(environmentName, table.tableName);
  table.grantReadWriteData(accountDeletionLambda);
  backend.accountDeletion.addEnvironment(environmentName, table.tableName);
}

const exportPolicyTables = [
  ["TENANT_SCORE_VISIBILITY_POLICY_TABLE_NAME", "TenantScoreVisibilityPolicy"],
  ["TENANT_TELEMETRY_POLICY_TABLE_NAME", "TenantTelemetryPolicy"],
] as const;

for (const [environmentName, modelName] of exportPolicyTables) {
  const table = requiredResource(backend.data.resources.tables[modelName], `${modelName} table`);
  table.grantReadData(userDataExportLambda);
  backend.userDataExport.addEnvironment(environmentName, table.tableName);
}

rawTelemetryTable.grantReadData(userDataExportLambda);
deletionPointerTable.grantReadData(userDataExportLambda);
backend.userDataExport.addEnvironment(
  "TELEMETRY_RAW_EVENT_TABLE_NAME",
  rawTelemetryTable.tableName,
);
backend.userDataExport.addEnvironment(
  "TELEMETRY_DELETION_POINTER_TABLE_NAME",
  deletionPointerTable.tableName,
);

rawTelemetryTable.grantReadWriteData(accountDeletionLambda);
deletionPointerTable.grantReadWriteData(accountDeletionLambda);
backend.accountDeletion.addEnvironment(
  "TELEMETRY_RAW_EVENT_TABLE_NAME",
  rawTelemetryTable.tableName,
);
backend.accountDeletion.addEnvironment(
  "TELEMETRY_DELETION_POINTER_TABLE_NAME",
  deletionPointerTable.tableName,
);
accountDeletionLambda.addToRolePolicy(
  new PolicyStatement({
    actions: ["cognito-idp:ListUsers", "cognito-idp:AdminDeleteUser"],
    resources: [cfnUserPool.attrArn],
  }),
);
backend.accountDeletion.addEnvironment("USER_POOL_ID", cfnUserPool.ref);

new EventSourceMapping(backend.data.stack, "TelemetryAggregateProjectionStream", {
  target: projectorLambda,
  eventSourceArn: rawTelemetryStreamArn,
  startingPosition: StartingPosition.TRIM_HORIZON,
  reportBatchItemFailures: true,
});

// Tutor relay (#99): the SSR server function calls the relay's function URL with a bearer derived
// from the TUTOR_RELAY_KEY secret. The relay may run AWS-RunShellScript only on the RMI-PC, which
// reaches the ollama-rotator on the NAS over SSH, like the Run Command calls of the platform project.
const TUTOR_RELAY_MANAGED_INSTANCE_ID = "mi-0c4f95e235b575da9";
const tutorRelayLambda = backend.tutorRelay.resources.lambda;
const tutorRelayStack = Stack.of(tutorRelayLambda);
tutorRelayLambda.addToRolePolicy(
  new PolicyStatement({
    actions: ["ssm:SendCommand"],
    resources: [
      `arn:aws:ssm:${tutorRelayStack.region}:${tutorRelayStack.account}:managed-instance/${TUTOR_RELAY_MANAGED_INSTANCE_ID}`,
      `arn:aws:ssm:${tutorRelayStack.region}::document/AWS-RunShellScript`,
    ],
  }),
);
// These SSM actions take no resource-level restriction; DescribeInstanceInformation feeds the
// relay's health check with the node's ping status.
tutorRelayLambda.addToRolePolicy(
  new PolicyStatement({
    actions: ["ssm:GetCommandInvocation", "ssm:CancelCommand", "ssm:DescribeInstanceInformation"],
    resources: ["*"],
  }),
);
backend.tutorRelay.addEnvironment(
  "TUTOR_RELAY_MANAGED_INSTANCE_ID",
  TUTOR_RELAY_MANAGED_INSTANCE_ID,
);
const tutorRelayUrl = tutorRelayLambda.addFunctionUrl({ authType: FunctionUrlAuthType.NONE });
backend.addOutput({ custom: { tutorRelayUrl: tutorRelayUrl.url } });
