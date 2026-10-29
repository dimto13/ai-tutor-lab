import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useAuth } from "@/auth/AuthContext";
import { hasApplicationPermission } from "@/auth/roles";
import { feedbackAttachments } from "@/adapters/feedbackAttachmentService";

export const Route = createFileRoute("/meldungen")({
  validateSearch: (search: Record<string, unknown>) => ({
    referenz:
      typeof search["referenz"] === "string" &&
      /^feedback-ref:[a-f0-9]{64}$/.test(search["referenz"])
        ? search["referenz"]
        : "",
  }),
  head: () => ({
    meta: [
      { title: "Geschützte Meldung – AI Training Lab" },
      { name: "robots", content: "noindex, nofollow" },
    ],
  }),
  component: ProtectedFeedbackReport,
});

function ProtectedFeedbackReport() {
  const { session, status } = useAuth();
  const { referenz } = Route.useSearch();
  const canTriage =
    status === "authenticated" &&
    hasApplicationPermission(session?.identity.roles ?? [], "feedback.triage");
  const report = useQuery({
    queryKey: [
      "feedback-report",
      session?.identity.userId,
      session?.identity.tenantId,
      session?.identity.roles.join(","),
      referenz,
    ],
    queryFn: () => feedbackAttachments.readReport(referenz),
    enabled: canTriage && Boolean(referenz),
    retry: false,
    gcTime: 0,
  });
  return (
    <main className="mx-auto w-full max-w-5xl p-6">
      <h1 className="text-xl font-semibold">Geschützte Meldung</h1>
      <p className="mt-2 text-sm text-muted-foreground">
        Nur berechtigte Personen können die Originalmeldung und ihre Anhänge öffnen.
      </p>
      {!referenz ? (
        <p role="alert" className="mt-4">
          Öffne die Diagnose-Verknüpfung aus dem zugehörigen Issue.
        </p>
      ) : !canTriage ? (
        <p role="alert" className="mt-4">
          Meldung nicht verfügbar oder Zugriff nicht erlaubt.
        </p>
      ) : report.isPending ? (
        <p role="status" className="mt-4">
          Meldung wird geladen …
        </p>
      ) : report.isError ? (
        <div role="alert" className="mt-4">
          <p>Meldung nicht verfügbar oder Zugriff nicht erlaubt.</p>
          <button type="button" className="mt-2 underline" onClick={() => void report.refetch()}>
            Erneut laden
          </button>
        </div>
      ) : (
        <article data-feedback-redact="true" className="mt-6 space-y-4">
          <p className="break-all text-xs">Meldungsreferenz: {report.data.reference}</p>
          <p className="text-sm">
            {report.data.scenarioId} · {report.data.mode}
          </p>
          <p className="whitespace-pre-wrap rounded border border-border p-4">{report.data.text}</p>
          {report.data.screenshotDataUrl ? (
            <figure>
              <img
                src={report.data.screenshotDataUrl}
                alt="Trainingsfläche zum Zeitpunkt der Meldung"
                className="max-w-full rounded border border-border"
              />
              <figcaption className="mt-2 text-sm">
                Geschützter Screenshot zur selben Meldungsreferenz.
              </figcaption>
            </figure>
          ) : (
            <p>Dieser Meldung wurde kein Screenshot beigefügt.</p>
          )}
        </article>
      )}
    </main>
  );
}
