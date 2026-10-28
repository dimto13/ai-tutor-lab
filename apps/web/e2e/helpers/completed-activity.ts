/** The actual loadTrainingState response used by the UI, never the old one-time score event. */
export interface CompletedActivity {
  sessionId: string;
  startedAt: number;
  finishedAt: number;
  activeMs: number | null;
  revision: number;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function completedActivityFromResponse(
  response: unknown,
  scenarioId: string,
  completedNotBefore = 0,
): CompletedActivity {
  const envelope = record(response);
  if (Array.isArray(envelope?.["errors"]) && envelope["errors"].length > 0)
    throw new Error("The UI's persisted completion read failed");
  const state = record(record(envelope?.["data"])?.["loadTrainingState"]);
  const raw = state?.["payload"];
  let decoded: unknown = raw;
  if (typeof raw === "string") {
    try {
      decoded = JSON.parse(raw) as unknown;
    } catch {
      throw new Error("The UI completion payload is not valid JSON");
    }
  }
  const payload = record(decoded);
  const id = payload?.["id"];
  const startedAt = payload?.["startedAt"];
  const finishedAt = payload?.["finishedAt"];
  const activeMs = payload?.["activeMs"];
  const revision = state?.["revision"];
  if (
    payload?.["scenarioId"] !== scenarioId ||
    payload?.["mode"] !== "guided" ||
    typeof id !== "string" ||
    id.length === 0 ||
    typeof startedAt !== "number" ||
    !Number.isFinite(startedAt) ||
    startedAt < 0 ||
    typeof finishedAt !== "number" ||
    !Number.isFinite(finishedAt) ||
    finishedAt <= 0 ||
    finishedAt < startedAt ||
    finishedAt < completedNotBefore ||
    typeof revision !== "number" ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    (activeMs !== undefined &&
      activeMs !== null &&
      (typeof activeMs !== "number" || !Number.isFinite(activeMs) || activeMs < 0))
  )
    throw new Error("The UI did not load a valid completed Guided attempt");
  if (typeof activeMs !== "number" && completedNotBefore > 0 && startedAt >= completedNotBefore)
    throw new Error("A newly started attempt must have measured active learning time");
  return {
    sessionId: id,
    startedAt,
    finishedAt,
    activeMs: typeof activeMs === "number" ? activeMs : null,
    revision,
  };
}

/** Session IDs survive restart in this product; the completion timestamp identifies the attempt. */
export function activitySelector(
  activity: Pick<CompletedActivity, "sessionId" | "finishedAt">,
): string {
  return `li[data-session-id=${JSON.stringify(activity.sessionId)}][data-finished-at="${activity.finishedAt}"]`;
}
