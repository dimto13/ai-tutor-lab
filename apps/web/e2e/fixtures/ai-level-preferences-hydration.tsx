import { createRoot } from "react-dom/client";
import { AuthProvider } from "../../src/auth/AuthContext";
import { AccountMenu } from "../../src/auth/AccountMenu";
import { createLocalAuthService } from "../../src/auth/localAuthService";
import {
  UserPreferencesProvider,
  useUserPreferences,
} from "../../src/profile/UserPreferencesContext";
import { UserProfileProvider, useUserProfile } from "../../src/profile/UserProfileContext";
import type {
  UserProfileRecord,
  UserProfileRepository,
  UserProfileSubject,
} from "../../src/profile/userProfileRepository";
import type {
  UserPreferencesRecord,
  UserPreferencesRepository,
  UserPreferencesSubject,
} from "../../src/profile/userPreferencesRepository";
import "../../src/styles.css";

// Only this isolated Vite dev HTML entry uses the deferred in-memory repository.
// No global overrides, live identities, network writes or production routes.
const mode = new URLSearchParams(window.location.search).get("mode") ?? "deferred";
const subject = { userId: "synthetic-hydration-user", tenantId: "personal:synthetic-hydration" };
const profileMode = new URLSearchParams(window.location.search).get("profileMode") ?? "ready";
const SAVED_PROFILE_NAME = "Cloud-saved profile name";
const profileRecord = (activeSubject: UserProfileSubject): UserProfileRecord => ({
  subject: activeSubject,
  revision: 1,
  displayName: SAVED_PROFILE_NAME,
  email: "hydration@example.invalid",
});
let resolveProfileDeferred!: (value: UserProfileRecord | null) => void;
const profileDeferred = new Promise<UserProfileRecord | null>((resolve) => {
  resolveProfileDeferred = resolve;
});
const profileRepository: UserProfileRepository = {
  load(activeSubject) {
    if (activeSubject.userId !== subject.userId || activeSubject.tenantId !== subject.tenantId) {
      return Promise.reject(new Error("Unexpected synthetic profile subject"));
    }
    return profileMode === "deferred"
      ? profileDeferred
      : Promise.resolve(profileRecord(activeSubject));
  },
  async save() {
    throw new Error("Synthetic profile hydration fixture forbids writes");
  },
};
const record = (activeSubject: UserPreferencesSubject): UserPreferencesRecord => ({
  subject: activeSubject,
  revision: 1,
  updatedAt: 1,
  language: "de",
  preferredTrainingMode: null,
  weeklyGoalMinutes: null,
  accessibility: null,
  selfAssessedAiLevel: "advanced",
});

let resolveDeferred!: (value: UserPreferencesRecord | null) => void;
let rejectDeferred!: (reason: Error) => void;
const deferred = new Promise<UserPreferencesRecord | null>((resolve, reject) => {
  resolveDeferred = resolve;
  rejectDeferred = reject;
});
const preferencesRepository: UserPreferencesRepository = {
  load(activeSubject) {
    if (activeSubject.userId !== subject.userId || activeSubject.tenantId !== subject.tenantId) {
      return Promise.reject(new Error("Unexpected synthetic subject"));
    }
    if (mode === "ready") return Promise.resolve(record(activeSubject));
    if (mode === "absent") return Promise.resolve(null);
    return deferred;
  },
  async save() {
    throw new Error("Synthetic hydration fixture forbids writes");
  },
};
const authService = createLocalAuthService({
  initiallyAuthenticated: true,
  identity: {
    userId: subject.userId,
    tenantId: subject.tenantId,
    email: "hydration@example.invalid",
    displayName: "Hydration Fixture",
    roles: [],
  },
});

function Fixture() {
  const preferences = useUserPreferences();
  const profile = useUserProfile();
  return (
    <main className="p-6">
      <p data-testid="profile-status">{profile.status}</p>
      <button
        type="button"
        data-testid="resolve-profile"
        onClick={() => resolveProfileDeferred(profileRecord(subject))}
      >
        Resolve saved profile
      </button>
      <p data-testid="preferences-status">{preferences.status}</p>
      <p data-testid="preferences-error">{preferences.error ?? "none"}</p>
      <button
        type="button"
        data-testid="resolve-advanced"
        onClick={() => resolveDeferred(record(subject))}
      >
        Resolve saved preferences
      </button>
      <button
        type="button"
        data-testid="reject-load"
        onClick={() => rejectDeferred(new Error("Synthetic load failed"))}
      >
        Reject preferences load
      </button>
      <AccountMenu />
    </main>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(
  <AuthProvider service={authService}>
    <UserProfileProvider repository={profileRepository}>
      <UserPreferencesProvider repository={preferencesRepository}>
        <Fixture />
      </UserPreferencesProvider>
    </UserProfileProvider>
  </AuthProvider>,
);
