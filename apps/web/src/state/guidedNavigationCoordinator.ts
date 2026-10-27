import type { RuntimeAdapter } from "@ai-train-lab/runtime-core";
import { canNavigateToGuidedStep } from "@ai-train-lab/training-engine";
import type { Scenario, TrainingSession } from "@ai-train-lab/training-engine";
import type { TrainingStatePersistence } from "./trainingStatePersistence";

const GUIDED_NAVIGATION_VERSION = 1 as const;
const GUIDED_NAVIGATION_STATE_RUNTIME_ID = "guided-navigation::state";

interface GuidedNavigationState {
  version: typeof GUIDED_NAVIGATION_VERSION;
  replayStepId: string;
}

interface GuidedStepCheckpoint {
  version: typeof GUIDED_NAVIGATION_VERSION;
  stepId: string;
  snapshot: unknown;
}

interface GuidedReturnCheckpoint {
  version: typeof GUIDED_NAVIGATION_VERSION;
  returnStepId: string;
  snapshot: unknown;
}

interface RuntimeSnapshot {
  runtime: RuntimeAdapter;
  snapshot: unknown;
}

function stepCheckpointRuntimeId(runtimeId: string, stepId: string): string {
  return `${runtimeId}::guided-step-checkpoint::${encodeURIComponent(stepId)}`;
}

function returnCheckpointRuntimeId(runtimeId: string): string {
  return `${runtimeId}::guided-replay-return`;
}

function parseNavigationState(value: unknown): GuidedNavigationState | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Partial<GuidedNavigationState>;
  if (
    candidate.version !== GUIDED_NAVIGATION_VERSION ||
    typeof candidate.replayStepId !== "string"
  ) {
    return null;
  }
  return {
    version: GUIDED_NAVIGATION_VERSION,
    replayStepId: candidate.replayStepId,
  };
}

function parseStepCheckpoint(value: unknown): GuidedStepCheckpoint | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Partial<GuidedStepCheckpoint>;
  if (
    candidate.version !== GUIDED_NAVIGATION_VERSION ||
    typeof candidate.stepId !== "string" ||
    !Object.prototype.hasOwnProperty.call(candidate, "snapshot")
  ) {
    return null;
  }
  return {
    version: GUIDED_NAVIGATION_VERSION,
    stepId: candidate.stepId,
    snapshot: candidate.snapshot,
  };
}

function parseReturnCheckpoint(value: unknown): GuidedReturnCheckpoint | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Partial<GuidedReturnCheckpoint>;
  if (
    candidate.version !== GUIDED_NAVIGATION_VERSION ||
    typeof candidate.returnStepId !== "string" ||
    !Object.prototype.hasOwnProperty.call(candidate, "snapshot")
  ) {
    return null;
  }
  return {
    version: GUIDED_NAVIGATION_VERSION,
    returnStepId: candidate.returnStepId,
    snapshot: candidate.snapshot,
  };
}

/**
 * Application-layer coordinator for deliberate Guided replay.
 * Runtime snapshots stay opaque and all product semantics remain in adapters.
 */
export class GuidedNavigationCoordinator {
  private readonly persistence: TrainingStatePersistence;
  private readonly runtimes: readonly RuntimeAdapter[];
  private readonly checkpointWrites = new Map<string, Promise<void>>();

  constructor(persistence: TrainingStatePersistence, runtimes: readonly RuntimeAdapter[]) {
    this.persistence = persistence;
    this.runtimes = runtimes;
  }

  async loadReplayStepId(session: TrainingSession, scenario: Scenario): Promise<string | null> {
    const state = parseNavigationState(
      await this.persistence.loadRuntimeSnapshot(GUIDED_NAVIGATION_STATE_RUNTIME_ID),
    );
    if (!state) return null;
    if (!canNavigateToGuidedStep(session, scenario, state.replayStepId)) return null;
    return session.statuses[state.replayStepId] === "COMPLETED" ? state.replayStepId : null;
  }

  async ensureStepEntryCheckpoints(stepId: string): Promise<void> {
    const existingWrite = this.checkpointWrites.get(stepId);
    if (existingWrite) return existingWrite;

    const write = this.persistStepEntryCheckpoints(stepId).finally(() => {
      if (this.checkpointWrites.get(stepId) === write) {
        this.checkpointWrites.delete(stepId);
      }
    });
    this.checkpointWrites.set(stepId, write);
    return write;
  }

  async enterReplay(targetStepId: string, returnStepId: string): Promise<void> {
    const beforeNavigation = await this.captureRuntimeSnapshots();
    for (const { runtime, snapshot } of beforeNavigation) {
      const slot = returnCheckpointRuntimeId(runtime.id);
      await this.persistence.loadRuntimeSnapshot(slot);
      await this.persistence.saveRuntimeSnapshot(slot, {
        version: GUIDED_NAVIGATION_VERSION,
        returnStepId,
        snapshot,
      } satisfies GuidedReturnCheckpoint);
    }

    try {
      await this.restoreStep(targetStepId);
      await this.persistReplayStep(targetStepId);
    } catch (error) {
      await this.rollbackRuntimeSnapshots(beforeNavigation);
      throw error;
    }
  }

  async switchReplay(targetStepId: string): Promise<void> {
    const beforeNavigation = await this.captureRuntimeSnapshots();
    try {
      await this.restoreStep(targetStepId);
      await this.persistReplayStep(targetStepId);
    } catch (error) {
      await this.rollbackRuntimeSnapshots(beforeNavigation);
      throw error;
    }
  }

  async returnToFurthest(returnStepId: string): Promise<void> {
    const checkpoints = await Promise.all(
      this.runtimes.map(async (runtime) => {
        const checkpoint = parseReturnCheckpoint(
          await this.persistence.loadRuntimeSnapshot(returnCheckpointRuntimeId(runtime.id)),
        );
        if (!checkpoint || checkpoint.returnStepId !== returnStepId) {
          throw new Error(`Guided return checkpoint unavailable for ${runtime.id}`);
        }
        return { runtime, snapshot: checkpoint.snapshot } satisfies RuntimeSnapshot;
      }),
    );
    const beforeReturn = await this.captureRuntimeSnapshots();

    try {
      await this.restoreRuntimeSnapshots(checkpoints);
      await this.deleteReplayState();
    } catch (error) {
      await this.rollbackRuntimeSnapshots(beforeReturn);
      throw error;
    }

    for (const { runtime } of checkpoints) {
      await this.persistence
        .deleteRuntimeSnapshot(returnCheckpointRuntimeId(runtime.id))
        .catch(() => undefined);
    }
  }

  async reset(stepIds: readonly string[]): Promise<void> {
    // A pending pre-restart checkpoint read may enqueue its write after a delete.
    // Drain those writes first so cleanup cannot leave an old checkpoint behind.
    // A failed writer must reject reset rather than publish a new attempt.
    await Promise.all(this.checkpointWrites.values());
    // Restart must fail closed if any old checkpoint cannot be removed.
    // Missing checkpoints are already idempotent at the persistence boundary.
    await this.deleteReplayState();
    for (const runtime of this.runtimes) {
      await this.persistence.deleteRuntimeSnapshot(returnCheckpointRuntimeId(runtime.id));
      for (const stepId of stepIds) {
        await this.persistence.deleteRuntimeSnapshot(stepCheckpointRuntimeId(runtime.id, stepId));
      }
    }
  }

  private async persistStepEntryCheckpoints(stepId: string): Promise<void> {
    // Capture every runtime before the first persistence read. Remote repositories can take long
    // enough that the learner performs the step while a load is in flight; snapshotting after that
    // I/O would persist the post-action state as the step-entry checkpoint and make replay appear to
    // do nothing. Capturing the complete runtime set first also keeps integration runtimes aligned.
    const entrySnapshots = await this.captureRuntimeSnapshots();

    for (const { runtime, snapshot } of entrySnapshots) {
      const slot = stepCheckpointRuntimeId(runtime.id, stepId);
      const existing = parseStepCheckpoint(await this.persistence.loadRuntimeSnapshot(slot));
      if (existing?.stepId === stepId) continue;
      await this.persistence.saveRuntimeSnapshot(slot, {
        version: GUIDED_NAVIGATION_VERSION,
        stepId,
        snapshot,
      } satisfies GuidedStepCheckpoint);
    }
  }

  private async captureRuntimeSnapshots(): Promise<RuntimeSnapshot[]> {
    return Promise.all(
      this.runtimes.map(async (runtime) => ({ runtime, snapshot: await runtime.snapshot() })),
    );
  }

  private async restoreStep(stepId: string): Promise<void> {
    const pendingCheckpoint = this.checkpointWrites.get(stepId);
    if (pendingCheckpoint) await pendingCheckpoint;

    const checkpoints = await Promise.all(
      this.runtimes.map(async (runtime) => {
        const checkpoint = parseStepCheckpoint(
          await this.persistence.loadRuntimeSnapshot(stepCheckpointRuntimeId(runtime.id, stepId)),
        );
        if (!checkpoint || checkpoint.stepId !== stepId) {
          throw new Error(`Guided step checkpoint unavailable for ${runtime.id}/${stepId}`);
        }
        return { runtime, snapshot: checkpoint.snapshot } satisfies RuntimeSnapshot;
      }),
    );
    await this.restoreRuntimeSnapshots(checkpoints);
  }

  private async restoreRuntimeSnapshots(snapshots: readonly RuntimeSnapshot[]): Promise<void> {
    for (const { runtime, snapshot } of snapshots) {
      await runtime.restore(snapshot);
      await this.persistence.loadRuntimeSnapshot(runtime.id);
      await this.persistence.saveRuntimeSnapshot(runtime.id, snapshot);
    }
  }

  private async rollbackRuntimeSnapshots(snapshots: readonly RuntimeSnapshot[]): Promise<void> {
    await Promise.all(
      snapshots.map(async ({ runtime, snapshot }) => {
        try {
          await runtime.restore(snapshot);
          await this.persistence.loadRuntimeSnapshot(runtime.id);
          await this.persistence.saveRuntimeSnapshot(runtime.id, snapshot);
        } catch {
          // Keep rolling back the remaining runtimes; the original transition error stays authoritative.
        }
      }),
    );
  }

  private async persistReplayStep(stepId: string): Promise<void> {
    await this.persistence.loadRuntimeSnapshot(GUIDED_NAVIGATION_STATE_RUNTIME_ID);
    await this.persistence.saveRuntimeSnapshot(GUIDED_NAVIGATION_STATE_RUNTIME_ID, {
      version: GUIDED_NAVIGATION_VERSION,
      replayStepId: stepId,
    } satisfies GuidedNavigationState);
  }

  private async deleteReplayState(): Promise<void> {
    await this.persistence.deleteRuntimeSnapshot(GUIDED_NAVIGATION_STATE_RUNTIME_ID);
  }
}
