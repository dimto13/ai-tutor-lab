import assert from "node:assert/strict";
import test from "node:test";

import {
  hasApplicationPermission,
  parseApplicationRolesFromGroups,
  permissionsForRoles,
} from "../src/auth/roles.ts";

test("role groups normalize independently from tenant membership", () => {
  assert.deepEqual(
    parseApplicationRolesFromGroups([
      "tenant:acme-training",
      "role:trainer",
      "role:author",
      "unrelated-provider-group",
    ]),
    ["author", "trainer"],
  );
});

test("sessions without an explicit role remain least-privileged learners", () => {
  assert.deepEqual(parseApplicationRolesFromGroups(["tenant:acme-training"]), ["learner"]);
});

test("unknown role groups fail closed", () => {
  assert.throws(
    () => parseApplicationRolesFromGroups(["role:super_admin"]),
    /unknown application role group/,
  );
});

test("approved owner membership can sign in for feedback triage without acquiring tenant administration", () => {
  const roles = parseApplicationRolesFromGroups(["role:owner", "tenant:acme-training"]);
  assert.deepEqual(roles, ["owner"]);
  assert.equal(hasApplicationPermission(roles, "feedback.triage"), true);
  assert.equal(hasApplicationPermission(roles, "tenant.admin"), false);
  assert.equal(hasApplicationPermission(roles, "content.author"), false);
  assert.equal(hasApplicationPermission(["learner"], "feedback.triage"), false);
});

test("role permissions keep existing roles and limit feedback triage to administrators and owners", () => {
  assert.deepEqual(permissionsForRoles(["learner"]), ["training.use"]);
  assert.deepEqual(permissionsForRoles(["author"]), ["training.use", "content.author"]);
  assert.deepEqual(permissionsForRoles(["trainer"]), [
    "training.use",
    "tenant.reporting.aggregate",
  ]);
  assert.deepEqual(permissionsForRoles(["tenant_admin"]), [
    "training.use",
    "content.author",
    "tenant.reporting.aggregate",
    "tenant.admin",
    "feedback.triage",
  ]);
});

test("trainer reporting permission does not imply tenant administration", () => {
  assert.equal(hasApplicationPermission(["trainer"], "tenant.reporting.aggregate"), true);
  assert.equal(hasApplicationPermission(["trainer"], "tenant.admin"), false);
  assert.equal(hasApplicationPermission(["tenant_admin"], "tenant.admin"), true);
});
