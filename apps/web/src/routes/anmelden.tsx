import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";

import { useAuth } from "@/auth/AuthContext";
import { SignInPanel } from "@/auth/SignInPanel";

interface AuthPageSearch {
  mode?: "registrieren";
  meldungsreferenz?: string;
}

export const Route = createFileRoute("/anmelden")({
  validateSearch: (search: Record<string, unknown>): AuthPageSearch => ({
    ...(search["mode"] === "registrieren" ? { mode: "registrieren" as const } : {}),
    ...(typeof search["meldungsreferenz"] === "string" &&
    /^feedback-ref:[a-f0-9]{64}$/.test(search["meldungsreferenz"])
      ? { meldungsreferenz: search["meldungsreferenz"] }
      : {}),
  }),
  head: () => ({
    meta: [
      { title: "Anmelden – AI Training Lab" },
      {
        name: "description",
        content: "Beim AI Training Lab anmelden oder ein Lernkonto registrieren.",
      },
      { name: "robots", content: "noindex" },
    ],
  }),
  component: SignInRoute,
});

function SignInRoute() {
  const auth = useAuth();
  const navigate = useNavigate();
  const search = Route.useSearch();
  const isAuthenticated = auth.status === "authenticated";

  useEffect(() => {
    if (!isAuthenticated) return;
    if (search.meldungsreferenz)
      void navigate({
        to: "/meldungen",
        search: { referenz: search.meldungsreferenz },
        replace: true,
      });
    else void navigate({ to: "/", replace: true });
  }, [isAuthenticated, navigate, search.meldungsreferenz]);

  return <SignInPanel initialMode={search.mode === "registrieren" ? "register" : "sign-in"} />;
}
