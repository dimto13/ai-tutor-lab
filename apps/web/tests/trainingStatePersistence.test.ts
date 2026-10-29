import assert from "node:assert/strict";
import test from "node:test";
import type { RuntimeAdapter } from "@ai-train-lab/runtime-core";
import {
  TrainingStateUnavailableError,
  createTrainingSession,
  completeTrainingStep,
  createDefaultValidatorRegistry,
  applyValidationResult,
  recordLastAction,
} from "@ai-train-lab/training-engine";
import type {
  Scenario,
  TrainingEvent,
  TrainingStateKey,
  TrainingStateRepository,
} from "@ai-train-lab/training-engine";
import { LocalStorageTrainingStateRepository } from "../src/state/localStorageTrainingStateRepository.ts";
import type { StorageLike } from "../src/state/localStorageTrainingStateRepository.ts";
import { createArtifactPreviewRuntime } from "../src/runtime/artifactPreviewRuntime.ts";
import { GuidedNavigationCoordinator } from "../src/state/guidedNavigationCoordinator.ts";
import {
  TrainingStatePersistence,
  ensureGuidedRecoveryCheckpointPersisted,
  guidedRecoveryCheckpointRuntimeId,
  isCurrentGuidedRecoveryCheckpointAttempt,
  restartAfterRuntimeCleanup,
  saveGuidedArtifactRevisionStep,
} from "../src/state/trainingStatePersistence.ts";

class MemoryStorage implements StorageLike {
  readonly values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }
}

const scenario: Scenario = {
  id: "persistence-coordinator.guided",
  mode: "guided",
  title: "Persistence coordinator",
  description: "Coordinator fixture",
  steps: [
    {
      id: "one",
      stepType: "explanation",
      title: "One",
      description: "One",
      instruction: "One",
      helpLevels: ["a", "b", "c"],
      successMessage: "done",
    },
  ],
};

const key: TrainingStateKey = {
  subject: { userId: "alice", tenantId: "tenant-a" },
  scenarioId: scenario.id,
  mode: "guided",
};

function coordinator(repository: LocalStorageTrainingStateRepository) {
  return new TrainingStatePersistence(repository, key, scenario);
}

test("serializes consecutive session writes without self-conflicts", async () => {
  const repository = new LocalStorageTrainingStateRepository(new MemoryStorage());
  const persistence = coordinator(repository);
  const initial = (await persistence.loadSession()).session;
  const first = recordLastAction(initial, "first");
  const second = recordLastAction(first, "second");

  const results = await Promise.all([
    persistence.saveSession(first),
    persistence.saveSession(second),
  ]);

  assert.deepEqual(results, [null, null]);
  const stored = await repository.loadSession(key);
  assert.equal(stored?.revision, 2);
  assert.equal(stored?.value.lastAction, "second");
});

test("returns persisted authority instead of overwriting a concurrent session", async () => {
  const repository = new LocalStorageTrainingStateRepository(new MemoryStorage());
  const firstClient = coordinator(repository);
  const secondClient = coordinator(repository);
  const firstInitial = (await firstClient.loadSession()).session;
  const secondInitial = (await secondClient.loadSession()).session;

  await firstClient.saveSession(recordLastAction(firstInitial, "first-client"));
  const authoritative = await secondClient.saveSession(
    recordLastAction(secondInitial, "second-client"),
  );

  assert.equal(authoritative?.lastAction, "first-client");
  const stored = await repository.loadSession(key);
  assert.equal(stored?.revision, 1);
  assert.equal(stored?.value.lastAction, "first-client");
});

test("serializes runtime snapshot writes per runtime", async () => {
  const repository = new LocalStorageTrainingStateRepository(new MemoryStorage());
  const persistence = coordinator(repository);

  await Promise.all([
    persistence.saveRuntimeSnapshot("vscode-sim", { value: 1 }),
    persistence.saveRuntimeSnapshot("vscode-sim", { value: 2 }),
  ]);

  const stored = await repository.loadRuntimeSnapshot(key, "vscode-sim");
  assert.equal(stored?.revision, 2);
  assert.deepEqual(stored?.value, { value: 2 });
});

test("serializes runtime deletes behind queued writes", async () => {
  const repository = new LocalStorageTrainingStateRepository(new MemoryStorage());
  const persistence = coordinator(repository);

  const save = persistence.saveRuntimeSnapshot("vscode-sim", { branch: "feature/queued" });
  const remove = persistence.deleteRuntimeSnapshot("vscode-sim");

  await Promise.all([save, remove]);
  assert.equal(await repository.loadRuntimeSnapshot(key, "vscode-sim"), null);
});

test("does not overwrite an existing runtime before the client restores it", async () => {
  const repository = new LocalStorageTrainingStateRepository(new MemoryStorage());
  const firstClient = coordinator(repository);
  const secondClient = coordinator(repository);

  await firstClient.saveRuntimeSnapshot("vscode-sim", { branch: "feature/server" });
  await secondClient.saveRuntimeSnapshot("vscode-sim", { branch: "main" });

  let stored = await repository.loadRuntimeSnapshot(key, "vscode-sim");
  assert.equal(stored?.revision, 1);
  assert.deepEqual(stored?.value, { branch: "feature/server" });

  const restored = await secondClient.loadRuntimeSnapshot("vscode-sim");
  assert.deepEqual(restored, { branch: "feature/server" });

  await secondClient.saveRuntimeSnapshot("vscode-sim", { branch: "feature/client-after-restore" });
  stored = await repository.loadRuntimeSnapshot(key, "vscode-sim");
  assert.equal(stored?.revision, 2);
  assert.deepEqual(stored?.value, { branch: "feature/client-after-restore" });
});

// #606: A runtime restore may read an empty snapshot while the learner is already editing.
// A delayed response must not overwrite the revision or return an empty state after a newer
// mutation was persisted, or the UI can show the edited artifact while Guided progress rewinds.
test("a delayed empty runtime restore cannot rewind a newer artifact mutation (#606)", async () => {
  const server = new LocalStorageTrainingStateRepository(new MemoryStorage());
  let readCount = 0;
  let releaseRead: (() => void) | undefined;
  let signalReadStarted: (() => void) | undefined;
  const readStarted = new Promise<void>((resolve) => {
    signalReadStarted = resolve;
  });
  const delayedRepository: TrainingStateRepository = {
    loadSession: (stateKey) => server.loadSession(stateKey),
    saveSession: (stateKey, session, options) => server.saveSession(stateKey, session, options),
    loadRuntimeSnapshot: async (stateKey, runtimeId) => {
      // Capture the response *before* the hold, like a slow server request.
      const captured = await server.loadRuntimeSnapshot(stateKey, runtimeId);
      readCount += 1;
      if (readCount === 2) {
        await new Promise<void>((resolve) => {
          releaseRead = resolve;
          signalReadStarted?.();
        });
      }
      return captured;
    },
    saveRuntimeSnapshot: (stateKey, runtimeId, snapshot, options) =>
      server.saveRuntimeSnapshot(stateKey, runtimeId, snapshot, options),
    deleteRuntimeSnapshot: (stateKey, runtimeId, options) =>
      server.deleteRuntimeSnapshot(stateKey, runtimeId, options),
  };
  const persistence = new TrainingStatePersistence(delayedRepository, key, scenario);
  const runtimeId = "artifact-preview";
  const applied = {
    appliedRevisionIds: ["summary-page-v2"],
    verifiedIds: ["summary-page"],
  };

  // A Guided attempt is already in progress when the panel begins restoration.
  const initialSession = (await persistence.loadSession()).session;
  const inProgress = recordLastAction(initialSession, "artifact.updated");
  assert.equal(await persistence.saveSession(inProgress), null);

  assert.equal(await persistence.loadRuntimeSnapshot(runtimeId), null);
  const pendingRestore = persistence.loadRuntimeSnapshot(runtimeId);
  await readStarted;

  // The mutation arrives while the older empty snapshot response is held.
  await persistence.saveRuntimeSnapshot(runtimeId, applied);
  assert.deepEqual((await server.loadRuntimeSnapshot(key, runtimeId))?.value, applied);
  const persistedSession = (await server.loadSession(key))?.value;
  assert.equal(persistedSession?.activeStepId, inProgress.activeStepId);
  assert.equal(persistedSession?.finishedAt, null);
  assert.equal(
    Object.values(persistedSession?.statuses ?? {}).filter((status) => status === "COMPLETED")
      .length,
    0,
  );
  if (!releaseRead) throw new Error("Delayed runtime read was not captured");
  releaseRead();

  // The original red regression must now observe the newer durable snapshot,
  // not the delayed empty response captured before the mutation.
  assert.deepEqual(
    await pendingRestore,
    applied,
    "late runtime restore must not report missing state after a newer local mutation",
  );
});

// #606: Sustained mutations invalidate every in-flight read. The coordinator must
// terminate without returning an old snapshot, then recover once writes settle.
test("a runtime restore fails closed after sustained concurrent mutations (#606)", async () => {
  const server = new LocalStorageTrainingStateRepository(new MemoryStorage());
  const runtimeId = "artifact-preview";
  let injectMutations = false;
  let mutations = 0;
  const racingRepository: TrainingStateRepository = {
    loadSession: (stateKey) => server.loadSession(stateKey),
    saveSession: (stateKey, session, options) => server.saveSession(stateKey, session, options),
    loadRuntimeSnapshot: async (stateKey, id) => {
      // Capture the stale response before the concurrent durable write.
      const captured = await server.loadRuntimeSnapshot(stateKey, id);
      if (injectMutations && id === runtimeId && mutations < 5) {
        mutations += 1;
        await persistence.saveRuntimeSnapshot(id, { version: mutations });
      }
      return captured;
    },
    saveRuntimeSnapshot: (stateKey, id, snapshot, options) =>
      server.saveRuntimeSnapshot(stateKey, id, snapshot, options),
    deleteRuntimeSnapshot: (stateKey, id, options) =>
      server.deleteRuntimeSnapshot(stateKey, id, options),
  };
  const persistence = new TrainingStatePersistence(racingRepository, key, scenario);
  assert.equal(await persistence.loadRuntimeSnapshot(runtimeId), null);
  injectMutations = true;

  await assert.rejects(
    persistence.loadRuntimeSnapshot(runtimeId),
    /Runtime snapshot changed during restore; retry after mutations settle/,
  );
  assert.equal(mutations, 5, "the restore must stop after five invalidated reads");
  assert.deepEqual((await server.loadRuntimeSnapshot(key, runtimeId))?.value, { version: 5 });

  // A rejected read must not poison the coordinator's revision cache or write chain.
  assert.deepEqual(await persistence.loadRuntimeSnapshot(runtimeId), { version: 5 });
  await persistence.saveRuntimeSnapshot(runtimeId, { version: 6 });
  assert.deepEqual((await server.loadRuntimeSnapshot(key, runtimeId))?.value, { version: 6 });
});

test("blocks stale reconnect writes until the runtime reloads authoritative state", async () => {
  const repository = new LocalStorageTrainingStateRepository(new MemoryStorage());
  const firstClient = coordinator(repository);
  const secondClient = coordinator(repository);

  await firstClient.saveRuntimeSnapshot("vscode-sim", { branch: "main" });
  assert.deepEqual(await secondClient.loadRuntimeSnapshot("vscode-sim"), { branch: "main" });

  await firstClient.saveRuntimeSnapshot("vscode-sim", { branch: "feature/server-newer" });
  await secondClient.saveRuntimeSnapshot("vscode-sim", { branch: "feature/stale-offline" });
  await secondClient.saveRuntimeSnapshot("vscode-sim", { branch: "feature/still-stale" });

  let stored = await repository.loadRuntimeSnapshot(key, "vscode-sim");
  assert.equal(stored?.revision, 2);
  assert.deepEqual(stored?.value, { branch: "feature/server-newer" });

  const restored = await secondClient.loadRuntimeSnapshot("vscode-sim");
  assert.deepEqual(restored, { branch: "feature/server-newer" });

  await secondClient.saveRuntimeSnapshot("vscode-sim", { branch: "feature/after-resync" });
  stored = await repository.loadRuntimeSnapshot(key, "vscode-sim");
  assert.equal(stored?.revision, 3);
  assert.deepEqual(stored?.value, { branch: "feature/after-resync" });
});

test("blocks stale runtime delete until authoritative state was restored", async () => {
  const repository = new LocalStorageTrainingStateRepository(new MemoryStorage());
  const firstClient = coordinator(repository);
  const secondClient = coordinator(repository);

  await firstClient.saveRuntimeSnapshot("vscode-sim", { branch: "main" });
  assert.deepEqual(await secondClient.loadRuntimeSnapshot("vscode-sim"), { branch: "main" });

  await firstClient.saveRuntimeSnapshot("vscode-sim", { branch: "feature/server-newer" });
  await secondClient.saveRuntimeSnapshot("vscode-sim", { branch: "feature/stale-offline" });

  await assert.rejects(
    secondClient.deleteRuntimeSnapshot("vscode-sim"),
    /must be restored before it can be deleted/,
  );
  assert.deepEqual((await repository.loadRuntimeSnapshot(key, "vscode-sim"))?.value, {
    branch: "feature/server-newer",
  });

  assert.deepEqual(await secondClient.loadRuntimeSnapshot("vscode-sim"), {
    branch: "feature/server-newer",
  });
  await secondClient.deleteRuntimeSnapshot("vscode-sim");
  assert.equal(await repository.loadRuntimeSnapshot(key, "vscode-sim"), null);
});

test("loads the latest session after queued writes complete", async () => {
  const repository = new LocalStorageTrainingStateRepository(new MemoryStorage());
  const persistence = coordinator(repository);
  const initial = createTrainingSession(scenario, scenario.id, 100, key.subject);

  const write = persistence.saveSession(recordLastAction(initial, "queued"));
  const loaded = persistence.loadSession();

  await write;
  assert.equal((await loaded).session.lastAction, "queued");
});

test("a failed authoritative write for a finished training reaches the caller", async () => {
  // #467 makes the offline buffer fail closed for completed sessions. That signal is only useful
  // if the coordinator propagates it instead of resolving as if the write had landed.
  const repository = new LocalStorageTrainingStateRepository(new MemoryStorage());
  const persistence = coordinator(repository);
  const initial = (await persistence.loadSession()).session;
  const finished = { ...initial, finishedAt: 1_700_000_000_000 };

  const unavailable = new TrainingStateUnavailableError(new Error("Failed to fetch"));
  const failing = new TrainingStatePersistence(
    {
      loadSession: async () => null,
      saveSession: async () => {
        throw unavailable;
      },
      loadRuntimeSnapshot: async () => null,
      saveRuntimeSnapshot: async () => {
        throw unavailable;
      },
      deleteRuntimeSnapshot: async () => {
        throw unavailable;
      },
    },
    key,
    scenario,
  );

  await assert.rejects(failing.saveSession(finished), TrainingStateUnavailableError);

  // The serialized write chain stays usable after the rejection.
  await assert.rejects(failing.saveSession(finished), TrainingStateUnavailableError);
  assert.equal((await persistence.loadSession()).session.finishedAt, null);
});

// #606 / 27-Oct Cloud differential: restart does not await runtime cleanup.
// Hold the old delete while the new attempt and its runtime mutation are queued.
// The coordinator must serialize the later snapshot write behind the delete,
// while the independently persisted session keeps the new attempt identity.
test("a queued restart deletion cannot erase the new attempt snapshot (#606)", async () => {
  const server = new LocalStorageTrainingStateRepository(new MemoryStorage());
  const runtimeId = "artifact-preview";
  let signalDeleteStarted: (() => void) | undefined;
  let releaseDelete: (() => void) | undefined;
  const deleteStarted = new Promise<void>((resolve) => {
    signalDeleteStarted = resolve;
  });
  const delayedRepository: TrainingStateRepository = {
    loadSession: (stateKey) => server.loadSession(stateKey),
    saveSession: (stateKey, session, options) => server.saveSession(stateKey, session, options),
    loadRuntimeSnapshot: (stateKey, id) => server.loadRuntimeSnapshot(stateKey, id),
    saveRuntimeSnapshot: (stateKey, id, snapshot, options) =>
      server.saveRuntimeSnapshot(stateKey, id, snapshot, options),
    deleteRuntimeSnapshot: async (stateKey, id, options) => {
      if (id === runtimeId) {
        await new Promise<void>((resolve) => {
          releaseDelete = resolve;
          signalDeleteStarted?.();
        });
      }
      return server.deleteRuntimeSnapshot(stateKey, id, options);
    },
  };
  const persistence = new TrainingStatePersistence(delayedRepository, key, scenario);
  const originalSession = (await persistence.loadSession()).session;
  const started = recordLastAction(originalSession, "artifact.old");
  await persistence.saveSession(started);
  await persistence.saveRuntimeSnapshot(runtimeId, { appliedRevisionIds: ["old"] });
  assert.deepEqual(await persistence.loadRuntimeSnapshot(runtimeId), {
    appliedRevisionIds: ["old"],
  });

  const pendingCleanup = persistence.deleteRuntimeSnapshot(runtimeId);
  await deleteStarted;
  const nextSession = createTrainingSession(
    scenario,
    scenario.id,
    started.startedAt + 1000,
    key.subject,
  );
  const pendingSessionWrite = persistence.saveSession(nextSession);
  const nextSnapshot = {
    appliedRevisionIds: ["summary-page-v2"],
    verifiedIds: ["summary-page"],
  };
  const pendingSnapshotWrite = persistence.saveRuntimeSnapshot(runtimeId, nextSnapshot);

  if (!releaseDelete) throw new Error("Restart cleanup did not reach the delayed delete");
  releaseDelete();
  const [sessionConflict] = await Promise.all([
    pendingSessionWrite,
    pendingCleanup,
    pendingSnapshotWrite,
  ]);
  assert.equal(sessionConflict, null);
  const persisted = await server.loadSession(key);
  assert.equal(persisted?.revision, 2);
  assert.equal(persisted?.value.startedAt, nextSession.startedAt);
  assert.equal(persisted?.value.activeStepId, nextSession.activeStepId);
  assert.deepEqual(persisted?.value.statuses, nextSession.statuses);
  assert.equal(persisted?.value.finishedAt, null);
  const runtime = await server.loadRuntimeSnapshot(key, runtimeId);
  assert.notEqual(runtime?.revision, null);
  assert.deepEqual(runtime?.value, nextSnapshot);
});

// #606 / 27-Oct Cloud differential: a competing client can write a newer
// authoritative step while another client still holds the original revision.
// The stale writer must surface the server winner instead of overwriting it.
test("a concurrent session conflict retains the authoritative step and attempt (#606)", async () => {
  const server = new LocalStorageTrainingStateRepository(new MemoryStorage());
  const twoStepScenario: Scenario = {
    ...scenario,
    steps: [
      ...scenario.steps,
      {
        ...scenario.steps[0],
        id: "two",
        title: "Two",
      },
    ],
  };
  const firstClient = new TrainingStatePersistence(server, key, twoStepScenario);
  const staleClient = new TrainingStatePersistence(server, key, twoStepScenario);
  const initial = (await firstClient.loadSession()).session;
  await staleClient.loadSession();

  const completedFirstStep = completeTrainingStep(initial, twoStepScenario, "one");
  assert.equal(completedFirstStep.activeStepId, "two");
  assert.equal(completedFirstStep.statuses["one"], "COMPLETED");
  assert.equal(await firstClient.saveSession(completedFirstStep), null);

  const staleAttempt = recordLastAction(initial, "stale-client-action");
  const authoritative = await staleClient.saveSession(staleAttempt);
  assert.equal(authoritative?.startedAt, initial.startedAt);
  assert.equal(authoritative?.activeStepId, "two");
  assert.equal(authoritative?.statuses["one"], "COMPLETED");
  assert.equal(authoritative?.finishedAt, null);
  const stored = await server.loadSession(key);
  assert.equal(stored?.revision, 1);
  assert.equal(stored?.value.activeStepId, "two");
  assert.equal(stored?.value.statuses["one"], "COMPLETED");
  assert.equal(stored?.value.startedAt, initial.startedAt);
});

// #606: GuidedNavigationCoordinator.reset traverses different checkpoint IDs in
// sequence. If a restart publishes the new attempt before that cleanup finishes,
// an old step-one delete can hold the reset while the new step-two checkpoint is
// written, then the resumed reset can delete the new checkpoint. Exercise the
// real coordinator and the production restart barrier, not a mocked reset.
test("Guided restart waits for cross-key cleanup before starting a new attempt (#606)", async () => {
  const server = new LocalStorageTrainingStateRepository(new MemoryStorage());
  const twoStepScenario: Scenario = {
    ...scenario,
    steps: [...scenario.steps, { ...scenario.steps[0], id: "two", title: "Two" }],
  };
  const runtimeId = "artifact-preview";
  const firstCheckpointId = `${runtimeId}::guided-step-checkpoint::one`;
  const secondCheckpointId = `${runtimeId}::guided-step-checkpoint::two`;
  let signalFirstDelete: (() => void) | undefined;
  let releaseFirstDelete: (() => void) | undefined;
  const firstDeleteStarted = new Promise<void>((resolve) => {
    signalFirstDelete = resolve;
  });
  const delayedRepository: TrainingStateRepository = {
    loadSession: (stateKey) => server.loadSession(stateKey),
    saveSession: (stateKey, session, options) => server.saveSession(stateKey, session, options),
    loadRuntimeSnapshot: (stateKey, id) => server.loadRuntimeSnapshot(stateKey, id),
    saveRuntimeSnapshot: (stateKey, id, snapshot, options) =>
      server.saveRuntimeSnapshot(stateKey, id, snapshot, options),
    deleteRuntimeSnapshot: async (stateKey, id, options) => {
      if (id === firstCheckpointId) {
        await new Promise<void>((resolve) => {
          releaseFirstDelete = resolve;
          signalFirstDelete?.();
        });
      }
      return server.deleteRuntimeSnapshot(stateKey, id, options);
    },
  };
  const persistence = new TrainingStatePersistence(delayedRepository, key, twoStepScenario);
  const runtimeState = { marker: "old-attempt" };
  const runtime = {
    id: runtimeId,
    async snapshot() {
      return { marker: runtimeState.marker };
    },
    async restore() {
      return;
    },
  } as unknown as RuntimeAdapter;
  const navigation = new GuidedNavigationCoordinator(persistence, [runtime]);

  const original = (await persistence.loadSession()).session;
  const oldAttempt = recordLastAction(original, "old-attempt");
  assert.equal(await persistence.saveSession(oldAttempt), null);
  await navigation.ensureStepEntryCheckpoints("one");
  assert.notEqual(await server.loadRuntimeSnapshot(key, firstCheckpointId), null);
  assert.equal(await server.loadRuntimeSnapshot(key, secondCheckpointId), null);

  const newAttempt = createTrainingSession(
    twoStepScenario,
    twoStepScenario.id,
    oldAttempt.startedAt + 1000,
    key.subject,
  );
  const progressed = completeTrainingStep(newAttempt, twoStepScenario, "one");
  let beganNewAttempt = false;
  const restart = restartAfterRuntimeCleanup(
    persistence,
    () => navigation.reset(["one", "two"]),
    [runtimeId],
    async () => {
      beganNewAttempt = true;
      assert.equal(await persistence.saveSession(progressed), null);
      runtimeState.marker = "new-attempt-step-two";
      await navigation.ensureStepEntryCheckpoints("two");
    },
  );
  await firstDeleteStarted;
  assert.equal(beganNewAttempt, false, "new attempt must wait for the old step-one delete");
  const heldSession = await server.loadSession(key);
  assert.equal(heldSession?.revision, 1);
  assert.equal(heldSession?.value.startedAt, oldAttempt.startedAt);
  assert.equal(await server.loadRuntimeSnapshot(key, secondCheckpointId), null);
  if (!releaseFirstDelete) throw new Error("Old checkpoint deletion was not held");
  releaseFirstDelete();
  await restart;

  const stored = await server.loadSession(key);
  assert.equal(stored?.revision, 2);
  assert.equal(stored?.value.startedAt, newAttempt.startedAt);
  assert.equal(stored?.value.activeStepId, "two");
  assert.equal(stored?.value.statuses["one"], "COMPLETED");
  assert.equal(stored?.value.finishedAt, null);
  assert.equal(await server.loadRuntimeSnapshot(key, firstCheckpointId), null);
  assert.deepEqual((await server.loadRuntimeSnapshot(key, secondCheckpointId))?.value, {
    version: 1,
    stepId: "two",
    snapshot: { marker: "new-attempt-step-two" },
  });
});

test("Guided restart fails closed on checkpoint deletion error and succeeds on retry (#606)", async () => {
  const server = new LocalStorageTrainingStateRepository(new MemoryStorage());
  const twoStepScenario: Scenario = {
    ...scenario,
    steps: [...scenario.steps, { ...scenario.steps[0], id: "two", title: "Two" }],
  };
  const runtimeId = "artifact-preview";
  const firstCheckpointId = `${runtimeId}::guided-step-checkpoint::one`;
  const secondCheckpointId = `${runtimeId}::guided-step-checkpoint::two`;
  let rejectFirstDelete = true;
  const failedDelete = new Error("synthetic guided checkpoint delete unavailable");
  const failingRepository: TrainingStateRepository = {
    loadSession: (stateKey) => server.loadSession(stateKey),
    saveSession: (stateKey, session, options) => server.saveSession(stateKey, session, options),
    loadRuntimeSnapshot: (stateKey, id) => server.loadRuntimeSnapshot(stateKey, id),
    saveRuntimeSnapshot: (stateKey, id, snapshot, options) =>
      server.saveRuntimeSnapshot(stateKey, id, snapshot, options),
    deleteRuntimeSnapshot: (stateKey, id, options) => {
      if (id === firstCheckpointId && rejectFirstDelete) {
        rejectFirstDelete = false;
        return Promise.reject(failedDelete);
      }
      return server.deleteRuntimeSnapshot(stateKey, id, options);
    },
  };
  const persistence = new TrainingStatePersistence(failingRepository, key, twoStepScenario);
  const runtimeState = { marker: "old-attempt" };
  const runtime = {
    id: runtimeId,
    async snapshot() {
      return { marker: runtimeState.marker };
    },
    async restore() {
      return;
    },
  } as unknown as RuntimeAdapter;
  const navigation = new GuidedNavigationCoordinator(persistence, [runtime]);

  const initial = (await persistence.loadSession()).session;
  const oldAttempt = completeTrainingStep(initial, twoStepScenario, "one");
  assert.equal(oldAttempt.activeStepId, "two");
  assert.equal(oldAttempt.statuses["one"], "COMPLETED");
  assert.equal(await persistence.saveSession(oldAttempt), null);
  await persistence.saveRuntimeSnapshot(runtimeId, { marker: "old-attempt" });
  await navigation.ensureStepEntryCheckpoints("one");
  await navigation.ensureStepEntryCheckpoints("two");
  const before = await server.loadSession(key);
  const firstBefore = await server.loadRuntimeSnapshot(key, firstCheckpointId);
  const secondBefore = await server.loadRuntimeSnapshot(key, secondCheckpointId);
  assert.notEqual(firstBefore, null);
  assert.notEqual(secondBefore, null);

  const nextAttempt = createTrainingSession(
    twoStepScenario,
    twoStepScenario.id,
    oldAttempt.startedAt + 1000,
    key.subject,
  );
  let beganNewAttempt = false;
  const beginNewAttempt = async () => {
    beganNewAttempt = true;
    assert.equal(await persistence.saveSession(nextAttempt), null);
  };
  const resetOldCheckpoints = () => navigation.reset(["one", "two"]);

  await assert.rejects(
    restartAfterRuntimeCleanup(persistence, resetOldCheckpoints, [runtimeId], beginNewAttempt),
    (error: unknown) => error === failedDelete,
  );
  assert.equal(beganNewAttempt, false, "failed cleanup must not publish a new attempt");
  const held = await server.loadSession(key);
  assert.equal(held?.revision, before?.revision);
  assert.equal(held?.value.startedAt, oldAttempt.startedAt);
  assert.equal(held?.value.activeStepId, "two");
  assert.deepEqual(held?.value.statuses, oldAttempt.statuses);
  assert.equal(held?.value.finishedAt, oldAttempt.finishedAt);
  assert.deepEqual(await server.loadRuntimeSnapshot(key, firstCheckpointId), firstBefore);
  assert.deepEqual(await server.loadRuntimeSnapshot(key, secondCheckpointId), secondBefore);
  assert.deepEqual((await server.loadRuntimeSnapshot(key, runtimeId))?.value, {
    marker: "old-attempt",
  });

  // The first reset may have deleted earlier slots; retry finishes the remaining cleanup.
  await restartAfterRuntimeCleanup(persistence, resetOldCheckpoints, [runtimeId], beginNewAttempt);
  assert.equal(beganNewAttempt, true);
  const saved = await server.loadSession(key);
  assert.equal(saved?.revision, (before?.revision ?? 0) + 1);
  assert.equal(saved?.value.startedAt, nextAttempt.startedAt);
  assert.equal(saved?.value.activeStepId, "one");
  assert.deepEqual(saved?.value.statuses, nextAttempt.statuses);
  assert.equal(saved?.value.finishedAt, null);
  assert.equal(await server.loadRuntimeSnapshot(key, firstCheckpointId), null);
  assert.equal(await server.loadRuntimeSnapshot(key, secondCheckpointId), null);
  assert.equal(await server.loadRuntimeSnapshot(key, runtimeId), null);
});

test("a pending checkpoint load cannot recreate old Guided state after restart (#606)", async () => {
  const server = new LocalStorageTrainingStateRepository(new MemoryStorage());
  const twoStepScenario: Scenario = {
    ...scenario,
    steps: [...scenario.steps, { ...scenario.steps[0], id: "two", title: "Two" }],
  };
  const runtimeId = "artifact-preview";
  const firstCheckpointId = `${runtimeId}::guided-step-checkpoint::one`;
  const secondCheckpointId = `${runtimeId}::guided-step-checkpoint::two`;
  let signalLoadStarted: (() => void) | undefined;
  let releasePendingLoad: (() => void) | undefined;
  let holdFirstCheckpointLoad = true;
  let firstCheckpointDeletes = 0;
  const loadStarted = new Promise<void>((resolve) => {
    signalLoadStarted = resolve;
  });
  const deferredRepository: TrainingStateRepository = {
    loadSession: (stateKey) => server.loadSession(stateKey),
    saveSession: (stateKey, session, options) => server.saveSession(stateKey, session, options),
    loadRuntimeSnapshot: async (stateKey, id) => {
      const captured = await server.loadRuntimeSnapshot(stateKey, id);
      if (id === firstCheckpointId && holdFirstCheckpointLoad) {
        holdFirstCheckpointLoad = false;
        await new Promise<void>((resolve) => {
          releasePendingLoad = resolve;
          signalLoadStarted?.();
        });
      }
      return captured;
    },
    saveRuntimeSnapshot: (stateKey, id, snapshot, options) =>
      server.saveRuntimeSnapshot(stateKey, id, snapshot, options),
    deleteRuntimeSnapshot: (stateKey, id, options) => {
      if (id === firstCheckpointId) firstCheckpointDeletes += 1;
      return server.deleteRuntimeSnapshot(stateKey, id, options);
    },
  };
  const persistence = new TrainingStatePersistence(deferredRepository, key, twoStepScenario);
  const runtimeState = { marker: "old-attempt" };
  const runtime = {
    id: runtimeId,
    async snapshot() {
      return { marker: runtimeState.marker };
    },
    async restore() {
      return;
    },
  } as unknown as RuntimeAdapter;
  const navigation = new GuidedNavigationCoordinator(persistence, [runtime]);

  const initial = (await persistence.loadSession()).session;
  const oldAttempt = completeTrainingStep(initial, twoStepScenario, "one");
  assert.equal(await persistence.saveSession(oldAttempt), null);
  await navigation.ensureStepEntryCheckpoints("two");
  assert.equal(await server.loadRuntimeSnapshot(key, firstCheckpointId), null);
  assert.notEqual(await server.loadRuntimeSnapshot(key, secondCheckpointId), null);

  // The old attempt captured its runtime, but its first-step checkpoint read has not returned.
  const pendingOldCheckpoint = navigation.ensureStepEntryCheckpoints("one");
  await loadStarted;
  const nextAttempt = createTrainingSession(
    twoStepScenario,
    twoStepScenario.id,
    oldAttempt.startedAt + 1000,
    key.subject,
  );
  const progressed = completeTrainingStep(nextAttempt, twoStepScenario, "one");
  let beganNewAttempt = false;
  const restart = restartAfterRuntimeCleanup(
    persistence,
    () => navigation.reset(["one", "two"]),
    [runtimeId],
    async () => {
      beganNewAttempt = true;
      assert.equal(await persistence.saveSession(progressed), null);
      runtimeState.marker = "new-attempt-step-two";
      await navigation.ensureStepEntryCheckpoints("two");
    },
  );

  // The synthetic repository performs no network I/O. One event-loop turn allows any
  // premature reset deletes to run while the old load is deliberately still held.
  await new Promise<void>((resolve) => setImmediate(resolve));
  const deletedBeforeOldLoadSettled = firstCheckpointDeletes > 0;
  const startedBeforeOldLoadSettled = beganNewAttempt;
  const held = await server.loadSession(key);
  const heldRevision = held?.revision;
  const heldStartedAt = held?.value.startedAt;
  const heldActiveStepId = held?.value.activeStepId;
  const heldStatuses = held?.value.statuses;
  const heldFinishedAt = held?.value.finishedAt;

  if (!releasePendingLoad) throw new Error("Old checkpoint load was not held");
  releasePendingLoad();
  await Promise.all([pendingOldCheckpoint, restart]);

  assert.equal(
    deletedBeforeOldLoadSettled,
    false,
    "reset must drain pending checkpoint writers before deleting old keys",
  );
  assert.equal(
    startedBeforeOldLoadSettled,
    false,
    "new attempt must not start while an old checkpoint load is pending",
  );
  assert.equal(heldRevision, 1);
  assert.equal(heldStartedAt, oldAttempt.startedAt);
  assert.equal(heldActiveStepId, "two");
  assert.deepEqual(heldStatuses, oldAttempt.statuses);
  assert.equal(heldFinishedAt, null);

  const saved = await server.loadSession(key);
  assert.equal(saved?.revision, 2);
  assert.equal(saved?.value.startedAt, nextAttempt.startedAt);
  assert.equal(saved?.value.activeStepId, "two");
  assert.equal(saved?.value.statuses.one, "COMPLETED");
  assert.equal(saved?.value.finishedAt, null);
  assert.equal(
    await server.loadRuntimeSnapshot(key, firstCheckpointId),
    null,
    "old pending checkpoint must not reappear after successful cleanup",
  );
  assert.deepEqual((await server.loadRuntimeSnapshot(key, secondCheckpointId))?.value, {
    version: 1,
    stepId: "two",
    snapshot: { marker: "new-attempt-step-two" },
  });
});

test("a delayed old Guided recovery read must not recreate a checkpoint after restart (#606)", async () => {
  const server = new LocalStorageTrainingStateRepository(new MemoryStorage());
  const twoStepScenario: Scenario = {
    ...scenario,
    steps: [...scenario.steps, { ...scenario.steps[0], id: "two", title: "Two" }],
  };
  const runtimeId = "artifact-preview";
  const recoveryId = guidedRecoveryCheckpointRuntimeId(runtimeId);
  let releaseOldRead: (() => void) | undefined;
  let signalReadStarted: (() => void) | undefined;
  let deferFirstRecoveryRead = true;
  const readStarted = new Promise<void>((resolve) => {
    signalReadStarted = resolve;
  });
  const deferredRepository: TrainingStateRepository = {
    loadSession: (stateKey) => server.loadSession(stateKey),
    saveSession: (stateKey, session, options) => server.saveSession(stateKey, session, options),
    loadRuntimeSnapshot: async (stateKey, id) => {
      const captured = await server.loadRuntimeSnapshot(stateKey, id);
      if (id === recoveryId && deferFirstRecoveryRead) {
        deferFirstRecoveryRead = false;
        await new Promise<void>((resolve) => {
          releaseOldRead = resolve;
          signalReadStarted?.();
        });
      }
      return captured;
    },
    saveRuntimeSnapshot: (stateKey, id, snapshot, options) =>
      server.saveRuntimeSnapshot(stateKey, id, snapshot, options),
    deleteRuntimeSnapshot: (stateKey, id, options) =>
      server.deleteRuntimeSnapshot(stateKey, id, options),
  };
  const persistence = new TrainingStatePersistence(deferredRepository, key, twoStepScenario);
  const initial = (await persistence.loadSession()).session;
  const oldAttempt = completeTrainingStep(initial, twoStepScenario, "one");
  assert.equal(oldAttempt.activeStepId, "two");
  assert.equal(await persistence.saveSession(oldAttempt), null);

  // Invoke the same production helper as TrainingProvider, with the old load held in flight.
  let currentAttempt = oldAttempt;
  let restartGeneration = 0;
  const originalGeneration = restartGeneration;
  const pendingOldRecovery = ensureGuidedRecoveryCheckpointPersisted(
    persistence,
    runtimeId,
    "two",
    { marker: "old-attempt" },
    () =>
      restartGeneration === originalGeneration &&
      currentAttempt.startedAt === oldAttempt.startedAt &&
      currentAttempt.activeStepId === "two",
  );
  await readStarted;

  const nextAttempt = createTrainingSession(
    twoStepScenario,
    twoStepScenario.id,
    oldAttempt.startedAt + 1000,
    key.subject,
  );
  let beganNewAttempt = false;
  restartGeneration += 1;
  await restartAfterRuntimeCleanup(persistence, null, [recoveryId], async () => {
    beganNewAttempt = true;
    currentAttempt = nextAttempt;
    assert.equal(await persistence.saveSession(nextAttempt), null);
  });

  const afterCleanup = await server.loadSession(key);
  assert.equal(beganNewAttempt, true);
  assert.equal(afterCleanup?.revision, 2);
  assert.equal(afterCleanup?.value.startedAt, nextAttempt.startedAt);
  assert.equal(afterCleanup?.value.activeStepId, "one");
  assert.deepEqual(afterCleanup?.value.statuses, nextAttempt.statuses);
  assert.equal(afterCleanup?.value.finishedAt, null);
  assert.equal(await server.loadRuntimeSnapshot(key, recoveryId), null);

  if (!releaseOldRead) throw new Error("The old recovery read was not held");
  releaseOldRead();
  await pendingOldRecovery;

  const persisted = await server.loadSession(key);
  assert.equal(persisted?.revision, 2);
  assert.equal(persisted?.value.startedAt, nextAttempt.startedAt);
  assert.equal(persisted?.value.activeStepId, "one");
  assert.deepEqual(persisted?.value.statuses, nextAttempt.statuses);
  assert.equal(persisted?.value.finishedAt, null);
  assert.equal(
    await server.loadRuntimeSnapshot(key, recoveryId),
    null,
    "a stale recovery load must not save an old checkpoint after restart cleanup",
  );
});

test("Guided recovery helper retains a valid same-attempt checkpoint (#606)", async () => {
  const server = new LocalStorageTrainingStateRepository(new MemoryStorage());
  const persistence = coordinator(server);
  const runtimeId = "artifact-preview";
  const recoveryId = guidedRecoveryCheckpointRuntimeId(runtimeId);

  await ensureGuidedRecoveryCheckpointPersisted(
    persistence,
    runtimeId,
    "one",
    { marker: "initial" },
    () => true,
  );
  const original = await server.loadRuntimeSnapshot(key, recoveryId);
  assert.deepEqual(original?.value, {
    version: 1,
    stepId: "one",
    snapshot: { marker: "initial" },
  });

  await ensureGuidedRecoveryCheckpointPersisted(
    persistence,
    runtimeId,
    "one",
    { marker: "later-event" },
    () => true,
  );
  assert.deepEqual(await server.loadRuntimeSnapshot(key, recoveryId), original);

  await ensureGuidedRecoveryCheckpointPersisted(
    persistence,
    runtimeId,
    "two",
    { marker: "obsolete-attempt" },
    () => false,
  );
  assert.deepEqual(await server.loadRuntimeSnapshot(key, recoveryId), original);
});

test("an unmounted Guided provider cannot enqueue recovery writes after remount (#606)", async () => {
  const server = new LocalStorageTrainingStateRepository(new MemoryStorage());
  const twoStepScenario: Scenario = {
    ...scenario,
    steps: [...scenario.steps, { ...scenario.steps[0], id: "two", title: "Two" }],
  };
  const runtimeId = "artifact-preview";
  const recoveryId = guidedRecoveryCheckpointRuntimeId(runtimeId);
  let releaseOldRead: (() => void) | undefined;
  let signalReadStarted: (() => void) | undefined;
  let deferOldRead = true;
  let recoverySaveCalls = 0;
  const oldReadStarted = new Promise<void>((resolve) => {
    signalReadStarted = resolve;
  });
  const repository: TrainingStateRepository = {
    loadSession: (stateKey) => server.loadSession(stateKey),
    saveSession: (stateKey, session, options) => server.saveSession(stateKey, session, options),
    loadRuntimeSnapshot: async (stateKey, id) => {
      const captured = await server.loadRuntimeSnapshot(stateKey, id);
      if (id === recoveryId && deferOldRead) {
        deferOldRead = false;
        await new Promise<void>((resolve) => {
          releaseOldRead = resolve;
          signalReadStarted?.();
        });
      }
      return captured;
    },
    saveRuntimeSnapshot: (stateKey, id, snapshot, options) => {
      if (id === recoveryId) recoverySaveCalls += 1;
      return server.saveRuntimeSnapshot(stateKey, id, snapshot, options);
    },
    deleteRuntimeSnapshot: (stateKey, id, options) =>
      server.deleteRuntimeSnapshot(stateKey, id, options),
  };
  const oldPersistence = new TrainingStatePersistence(repository, key, twoStepScenario);
  const initial = (await oldPersistence.loadSession()).session;
  const oldAttempt = completeTrainingStep(initial, twoStepScenario, "one");
  assert.equal(oldAttempt.activeStepId, "two");
  assert.equal(await oldPersistence.saveSession(oldAttempt), null);

  // Both production functions are exercised: the exact provider predicate and write helper.
  const oldExpected = {
    persistence: oldPersistence,
    restartGeneration: 0,
    hydrationGeneration: 0,
    startedAt: oldAttempt.startedAt,
    stepId: "two",
  };
  const oldCurrent = {
    restartPending: false,
    restartGeneration: 0,
    hydrationGeneration: 0,
    persistence: oldPersistence,
    startedAt: oldAttempt.startedAt,
    activeStepId: "two",
    replayStepId: null,
  };
  const oldPendingWrite = ensureGuidedRecoveryCheckpointPersisted(
    oldPersistence,
    runtimeId,
    "two",
    { marker: "unmounted-provider" },
    () => isCurrentGuidedRecoveryCheckpointAttempt(oldExpected, oldCurrent),
  );
  await oldReadStarted;

  // TrainingProvider.cancelHydration increments the generation on unmount.
  // The remount has the same subject/scenario but a separate persistence instance.
  oldCurrent.hydrationGeneration += 1;
  const newPersistence = new TrainingStatePersistence(repository, key, twoStepScenario);
  const remountedAttempt = (await newPersistence.loadSession()).session;
  assert.equal(remountedAttempt.startedAt, oldAttempt.startedAt);
  assert.equal(remountedAttempt.activeStepId, "two");
  const newExpected = {
    persistence: newPersistence,
    restartGeneration: 0,
    hydrationGeneration: 0,
    startedAt: remountedAttempt.startedAt,
    stepId: "two",
  };
  const newCurrent = {
    ...oldCurrent,
    hydrationGeneration: 0,
    persistence: newPersistence,
  };
  await ensureGuidedRecoveryCheckpointPersisted(
    newPersistence,
    runtimeId,
    "two",
    { marker: "remounted-provider" },
    () => isCurrentGuidedRecoveryCheckpointAttempt(newExpected, newCurrent),
  );
  const checkpointBeforeOldRead = await server.loadRuntimeSnapshot(key, recoveryId);
  assert.deepEqual(checkpointBeforeOldRead?.value, {
    version: 1,
    stepId: "two",
    snapshot: { marker: "remounted-provider" },
  });
  assert.equal(recoverySaveCalls, 1, "valid remounted recovery must be saved");

  if (!releaseOldRead) throw new Error("Old provider recovery read was not deferred");
  releaseOldRead();
  await oldPendingWrite;

  // The repository CAS may reject the old write, but it must not even be enqueued.
  assert.equal(recoverySaveCalls, 1, "unmounted provider must not enqueue a stale save");
  assert.deepEqual(await server.loadRuntimeSnapshot(key, recoveryId), checkpointBeforeOldRead);
  const persistedSession = await server.loadSession(key);
  assert.equal(persistedSession?.revision, 1);
  assert.equal(persistedSession?.value.startedAt, oldAttempt.startedAt);
  assert.equal(persistedSession?.value.activeStepId, "two");
  assert.deepEqual(persistedSession?.value.statuses, oldAttempt.statuses);
  assert.equal(persistedSession?.value.finishedAt, null);
});
// #606 / release67: use the real artifact adapter and production persistence coordinator.
// The old server response is captured before step 3 applies the revision, then released
// after the actual adapter mutation has been saved. A stale restore must not undo it.
test("late artifact runtime restore preserves applied revision and Guided verification (#606)", async () => {
  const server = new LocalStorageTrainingStateRepository(new MemoryStorage());
  const runtime = createArtifactPreviewRuntime();
  const scenarioWithArtifactSteps: Scenario = {
    ...scenario,
    id: "artifact-preview-foundation.guided",
    steps: [
      "select-html-artifact",
      "switch-to-source",
      "apply-artifact-revision",
      "verify-artifact",
    ].map((id) => ({ ...scenario.steps[0]!, id })),
  };
  const artifactKey: TrainingStateKey = {
    ...key,
    scenarioId: scenarioWithArtifactSteps.id,
  };
  const baseArtifact = {
    id: "summary-page",
    type: "html" as const,
    title: "Team-Übersicht",
    html: "<section><p>Vorbereitung</p></section>",
  };
  const initialSnapshot = {
    artifacts: [baseArtifact],
    activeArtifactId: "summary-page",
    viewMode: "preview",
    revisions: [
      {
        id: "summary-page-v2",
        artifactId: "summary-page",
        label: "Freigabestatus ergänzen",
        next: { ...baseArtifact, html: "<section><p>Freigabe bereit</p></section>" },
      },
    ],
    appliedRevisionIds: [],
    verifiedIds: [],
  };
  await runtime.restore(initialSnapshot);

  let holdNextRead = false;
  let signalReadStarted: (() => void) | undefined;
  let releaseRead: (() => void) | undefined;
  const readStarted = new Promise<void>((resolve) => {
    signalReadStarted = resolve;
  });
  const delayedRepository: TrainingStateRepository = {
    loadSession: (stateKey) => server.loadSession(stateKey),
    saveSession: (stateKey, session, options) => server.saveSession(stateKey, session, options),
    loadRuntimeSnapshot: async (stateKey, runtimeId) => {
      const captured = await server.loadRuntimeSnapshot(stateKey, runtimeId);
      if (runtimeId === runtime.id && holdNextRead) {
        holdNextRead = false;
        await new Promise<void>((resolve) => {
          releaseRead = resolve;
          signalReadStarted?.();
        });
      }
      return captured;
    },
    saveRuntimeSnapshot: (stateKey, runtimeId, snapshot, options) =>
      server.saveRuntimeSnapshot(stateKey, runtimeId, snapshot, options),
    deleteRuntimeSnapshot: (stateKey, runtimeId, options) =>
      server.deleteRuntimeSnapshot(stateKey, runtimeId, options),
  };
  const persistence = new TrainingStatePersistence(
    delayedRepository,
    artifactKey,
    scenarioWithArtifactSteps,
  );
  const pendingWrites: Promise<void>[] = [];
  const events: TrainingEvent[] = [];
  runtime.subscribeState((state, reason) => {
    if (reason === "mutation") {
      pendingWrites.push(persistence.saveRuntimeSnapshot(runtime.id, state));
    }
  });
  runtime.subscribe((event) => {
    events.push(event);
  });
  const validator = createDefaultValidatorRegistry();
  const revisionValidation = {
    kind: "event",
    type: "artifact.updated",
    match: { artifactId: "summary-page", revisionId: "summary-page-v2" },
  } as const;
  const verificationValidation = {
    kind: "event",
    type: "artifact.verified",
    match: {
      artifactId: "summary-page",
      artifactType: "html",
      revisionId: "summary-page-v2",
    },
  } as const;

  await persistence.loadRuntimeSnapshot(runtime.id);
  await persistence.saveRuntimeSnapshot(runtime.id, await runtime.snapshot());
  let progress = (await persistence.loadSession()).session;
  progress = completeTrainingStep(progress, scenarioWithArtifactSteps, "select-html-artifact");
  progress = completeTrainingStep(progress, scenarioWithArtifactSteps, "switch-to-source");
  assert.equal(progress.activeStepId, "apply-artifact-revision");

  holdNextRead = true;
  const pendingRestore = persistence.loadRuntimeSnapshot(runtime.id);
  await readStarted;
  runtime.applyRevision("summary-page-v2");
  const revisionEvent = events.at(-1);
  assert.ok(revisionEvent);
  const revisionResult = await validator.validate(revisionValidation, { event: revisionEvent });
  assert.equal(revisionResult.outcome, "pass");
  progress = applyValidationResult(
    progress,
    scenarioWithArtifactSteps,
    "apply-artifact-revision",
    revisionResult,
  );
  assert.equal(progress.activeStepId, "verify-artifact");
  assert.equal(progress.finishedAt, null);
  await persistence.saveSession(progress);
  await Promise.all(pendingWrites);
  assert.deepEqual(
    (await server.loadRuntimeSnapshot(artifactKey, runtime.id))?.value,
    await runtime.snapshot(),
  );

  if (!releaseRead) throw new Error("Pre-revision runtime load was not held");
  releaseRead();
  const recovered = await pendingRestore;
  await runtime.restore(recovered);
  assert.deepEqual(await runtime.query("artifact.appliedRevisionIds"), ["summary-page-v2"]);

  runtime.verifyActiveArtifact();
  const verificationEvent = events.at(-1);
  assert.ok(verificationEvent);
  assert.equal(
    (verificationEvent.payload as Record<string, unknown>)["revisionId"],
    "summary-page-v2",
  );
  const verificationResult = await validator.validate(verificationValidation, {
    event: verificationEvent,
  });
  assert.equal(verificationResult.outcome, "pass");
  const completed = applyValidationResult(
    progress,
    scenarioWithArtifactSteps,
    "verify-artifact",
    verificationResult,
  );
  assert.equal(completed.statuses["verify-artifact"], "COMPLETED");
  assert.notEqual(completed.finishedAt, null);
  await persistence.saveSession(completed);
  assert.equal((await server.loadSession(artifactKey))?.value.finishedAt, completed.finishedAt);

  // An already verified, intact revision must still produce an accepted real action.
  runtime.verifyActiveArtifact();
  const repeatedVerification = events.at(-1);
  assert.ok(repeatedVerification);
  assert.equal(
    (await validator.validate(verificationValidation, { event: repeatedVerification })).outcome,
    "pass",
  );

  // A missing revision is not an acceptable final action, even if the tool says verified.
  await runtime.restore(initialSnapshot);
  runtime.verifyActiveArtifact();
  const missingRevisionEvent = events.at(-1);
  assert.ok(missingRevisionEvent);
  assert.equal((missingRevisionEvent.payload as Record<string, unknown>)["revisionId"], null);
  const missingRevisionResult = await validator.validate(verificationValidation, {
    event: missingRevisionEvent,
  });
  assert.equal(missingRevisionResult.outcome, "near-miss");
  const rejected = applyValidationResult(
    progress,
    scenarioWithArtifactSteps,
    "verify-artifact",
    missingRevisionResult,
  );
  assert.equal(rejected.activeStepId, "verify-artifact");
  assert.equal(rejected.finishedAt, null);
  assert.equal(rejected.statuses["verify-artifact"], "VALIDATION_FAILED");
});

/**
 * #606: The panel queues runtime writes before emitting artifact.updated.
 * Exercise the exact production Guided commit helper while holding/rejecting
 * that real repository write. A step-4 session must not become durable first.
 */
test("cross-record Guided revision durability survives a delayed or rejected runtime write (#606)", async (t) => {
  for (const writeMode of ["rejected", "durable"] as const) {
    await t.test(`${writeMode} runtime write`, async () => {
      const server = new LocalStorageTrainingStateRepository(new MemoryStorage());
      const runtime = createArtifactPreviewRuntime();
      const artifactScenario: Scenario = {
        ...scenario,
        id: "artifact-preview-foundation.guided",
        steps: [
          "select-html-artifact",
          "switch-to-source",
          "apply-artifact-revision",
          "verify-artifact",
        ].map((id) => ({ ...scenario.steps[0]!, id })),
      };
      const artifactKey: TrainingStateKey = {
        ...key,
        scenarioId: artifactScenario.id,
      };
      const artifact = {
        id: "summary-page",
        type: "html" as const,
        title: "Team-Übersicht",
        html: "<section><p>Vorbereitung</p></section>",
      };
      const initialSnapshot = {
        artifacts: [artifact],
        activeArtifactId: artifact.id,
        viewMode: "preview" as const,
        revisions: [
          {
            id: "summary-page-v2",
            artifactId: artifact.id,
            label: "Freigabestatus ergänzen",
            next: { ...artifact, html: "<section><p>Freigabe bereit</p></section>" },
          },
        ],
        appliedRevisionIds: [] as string[],
        verifiedIds: [] as string[],
      };

      let releaseRevisionWrite: (() => void) | undefined;
      let signalRevisionWriteStarted: (() => void) | undefined;
      const revisionWriteStarted = new Promise<void>((resolve) => {
        signalRevisionWriteStarted = resolve;
      });
      let rejectRevisionWrite = writeMode === "rejected";
      const repository: TrainingStateRepository = {
        loadSession: (stateKey) => server.loadSession(stateKey),
        saveSession: (stateKey, session, options) => server.saveSession(stateKey, session, options),
        loadRuntimeSnapshot: (stateKey, runtimeId) =>
          server.loadRuntimeSnapshot(stateKey, runtimeId),
        saveRuntimeSnapshot: async (stateKey, runtimeId, snapshot, options) => {
          const revisionIds = (snapshot as { appliedRevisionIds?: string[] }).appliedRevisionIds;
          if (
            runtimeId === runtime.id &&
            revisionIds?.includes("summary-page-v2") &&
            rejectRevisionWrite
          ) {
            rejectRevisionWrite = false;
            await new Promise<void>((resolve) => {
              releaseRevisionWrite = resolve;
              signalRevisionWriteStarted?.();
            });
            throw new Error("Injected rejected artifact snapshot write");
          }
          return server.saveRuntimeSnapshot(stateKey, runtimeId, snapshot, options);
        },
        deleteRuntimeSnapshot: (stateKey, runtimeId, options) =>
          server.deleteRuntimeSnapshot(stateKey, runtimeId, options),
      };
      const persistence = new TrainingStatePersistence(repository, artifactKey, artifactScenario);
      await runtime.restore(initialSnapshot);
      await persistence.loadRuntimeSnapshot(runtime.id);
      await persistence.saveRuntimeSnapshot(runtime.id, await runtime.snapshot());

      // This is an already-restored attempt at Guided step 3, not a new session.
      let progress = (await persistence.loadSession()).session;
      progress = completeTrainingStep(progress, artifactScenario, "select-html-artifact");
      progress = completeTrainingStep(progress, artifactScenario, "switch-to-source");
      assert.equal(progress.activeStepId, "apply-artifact-revision");
      await persistence.saveSession(progress);
      const startedAt = progress.startedAt;

      const pendingWrites: Promise<void>[] = [];
      runtime.subscribeState((state, reason) => {
        if (reason === "mutation") {
          // The production TrainingProvider callback also deliberately swallows
          // a failed runtime write; the coordinator and adapter remain real.
          pendingWrites.push(
            persistence.saveRuntimeSnapshot(runtime.id, state).catch(() => undefined),
          );
        }
      });
      const events: TrainingEvent[] = [];
      runtime.subscribe((event) => events.push(event));
      const validator = createDefaultValidatorRegistry();
      const revisionValidation = {
        kind: "event",
        type: "artifact.updated",
        match: { artifactId: artifact.id, revisionId: "summary-page-v2" },
      } as const;
      const verificationValidation = {
        kind: "event",
        type: "artifact.verified",
        match: {
          artifactId: artifact.id,
          artifactType: "html",
          revisionId: "summary-page-v2",
        },
      } as const;

      runtime.applyRevision("summary-page-v2");
      if (writeMode === "rejected") await revisionWriteStarted;
      else await Promise.all(pendingWrites);
      const revisionEvent = events.at(-1);
      assert.ok(revisionEvent);
      const revisionResult = await validator.validate(revisionValidation, {
        event: revisionEvent,
      });
      assert.equal(revisionResult.outcome, "pass");
      progress = applyValidationResult(
        progress,
        artifactScenario,
        "apply-artifact-revision",
        revisionResult,
      );
      assert.equal(progress.activeStepId, "verify-artifact");

      // The same helper invoked by TrainingProvider must wait for the panel's
      // runtime write and reject a step-4 session if the revision is not durable.
      const saveAttempt = saveGuidedArtifactRevisionStep(
        persistence,
        runtime.id,
        artifact.id,
        "summary-page-v2",
        progress,
        () => true,
      );
      try {
        const sessionWhileHeld = await server.loadSession(artifactKey);
        const runtimeWhileHeld = await server.loadRuntimeSnapshot(artifactKey, runtime.id);
        if (writeMode === "rejected") {
          assert.equal(
            sessionWhileHeld?.value.activeStepId,
            "apply-artifact-revision",
            "step 4 must not commit before its runtime revision is durable",
          );
          assert.deepEqual(
            (runtimeWhileHeld?.value as { appliedRevisionIds: string[] }).appliedRevisionIds,
            [],
            "the held runtime write must not be mistaken for a durable revision",
          );
          releaseRevisionWrite?.();
          await assert.rejects(saveAttempt, /not durably persisted/);
          await Promise.all(pendingWrites);
        } else {
          await saveAttempt;
        }

        const durableSession = await server.loadSession(artifactKey);
        assert.equal(
          durableSession?.value.activeStepId,
          writeMode === "rejected" ? "apply-artifact-revision" : "verify-artifact",
        );
        assert.equal(durableSession?.value.startedAt, startedAt);
        assert.equal(durableSession?.value.finishedAt, null);

        const persistedRuntime = await server.loadRuntimeSnapshot(artifactKey, runtime.id);
        assert.ok(persistedRuntime);
        const resumed = createArtifactPreviewRuntime();
        const resumedEvents: TrainingEvent[] = [];
        resumed.subscribe((event) => resumedEvents.push(event));
        await resumed.restore(persistedRuntime.value);
        resumed.verifyActiveArtifact();
        const verificationEvent = resumedEvents.at(-1);
        assert.ok(verificationEvent);
        const verificationResult = await validator.validate(verificationValidation, {
          event: verificationEvent,
        });
        if (writeMode === "rejected") {
          assert.equal((verificationEvent.payload as Record<string, unknown>)["revisionId"], null);
          assert.equal(verificationResult.outcome, "near-miss");
          const resumedProgress = (await persistence.loadSession()).session;
          assert.equal(resumedProgress.activeStepId, "apply-artifact-revision");
          assert.notEqual(resumedProgress.statuses["verify-artifact"], "COMPLETED");
          assert.equal(resumedProgress.finishedAt, null);
        } else {
          assert.equal(
            (verificationEvent.payload as Record<string, unknown>)["revisionId"],
            "summary-page-v2",
          );
          assert.equal(verificationResult.outcome, "pass");
          const resumedProgress = applyValidationResult(
            progress,
            artifactScenario,
            "verify-artifact",
            verificationResult,
          );
          assert.equal(resumedProgress.statuses["verify-artifact"], "COMPLETED");
          assert.notEqual(resumedProgress.finishedAt, null);
        }

        assert.ok(
          durableSession?.value.activeStepId !== "verify-artifact" ||
            verificationResult.outcome === "pass",
          "Guided step 4 was saved without its required durable artifact revision",
        );
      } finally {
        releaseRevisionWrite?.();
        await Promise.all(pendingWrites);
      }
    });
  }
});
