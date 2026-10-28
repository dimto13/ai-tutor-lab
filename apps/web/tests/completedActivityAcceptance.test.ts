import assert from "node:assert/strict";
import test from "node:test";
import {
  completedActivityFromResponse,
  activitySelector,
} from "../e2e/helpers/completed-activity.ts";

const scenario = "artifact-preview-foundation.guided";
const payload = {
  id: scenario,
  scenarioId: scenario,
  mode: "guided",
  startedAt: 1000,
  finishedAt: 5000,
  activeMs: 2400,
};
const response = (changes: Record<string, unknown> = {}, revision = 7) => ({
  data: { loadTrainingState: { revision, payload: JSON.stringify({ ...payload, ...changes }) } },
});

test("activity acceptance uses the UI's server-loaded attempt and measured duration", () => {
  assert.deepEqual(completedActivityFromResponse(response(), scenario), {
    sessionId: scenario,
    startedAt: 1000,
    finishedAt: 5000,
    activeMs: 2400,
    revision: 7,
  });
});

test("a reused session id cannot match a prior completion", () => {
  const old = completedActivityFromResponse(response({ finishedAt: 3000 }), scenario);
  const current = completedActivityFromResponse(response(), scenario);
  assert.equal(old.sessionId, current.sessionId);
  assert.notEqual(activitySelector(old), activitySelector(current));
  assert.match(activitySelector(current), /data-finished-at="5000"/);
});

test("legacy duration stays unknown, while a genuinely measured zero remains numeric", () => {
  assert.equal(
    completedActivityFromResponse(response({ activeMs: null }), scenario).activeMs,
    null,
  );
  assert.equal(
    completedActivityFromResponse(response({ activeMs: undefined }), scenario).activeMs,
    null,
  );
  assert.equal(completedActivityFromResponse(response({ activeMs: 0 }), scenario).activeMs, 0);
});

test("failed, incomplete, wrong-scope or malformed server reads cannot satisfy acceptance", () => {
  for (const value of [
    { errors: [{ message: "read failed" }], ...response() },
    response({ finishedAt: null }),
    response({ startedAt: 0, finishedAt: 0 }),
    response({ finishedAt: 500 }),
    response({ startedAt: NaN }),
    response({ scenarioId: "other" }),
    response({ mode: "explore" }),
    response({ activeMs: -1 }),
    response({}, 0),
    { data: { loadTrainingState: { revision: 1, payload: "invalid" } } },
  ])
    assert.throws(() => completedActivityFromResponse(value, scenario));
});

test("a stale server completion cannot stand in for the learner actions just observed", () => {
  assert.throws(() => completedActivityFromResponse(response(), scenario, 5001));
  assert.equal(completedActivityFromResponse(response(), scenario, 5000).finishedAt, 5000);
});

test("only an attempt begun before the observed actions can have legacy unknown duration", () => {
  for (const activeMs of [null, undefined]) {
    const current = response({ startedAt: 3000, activeMs });
    assert.throws(() => completedActivityFromResponse(current, scenario, 3000));
    assert.equal(completedActivityFromResponse(current, scenario, 3001).activeMs, null);
  }
  assert.equal(
    completedActivityFromResponse(response({ startedAt: 3000, activeMs: 0 }), scenario, 3000)
      .activeMs,
    0,
  );
});
