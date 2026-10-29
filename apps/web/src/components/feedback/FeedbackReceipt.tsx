import { useState } from "react";
import type { FeedbackIssueReference } from "@/lib/feedbackIssue";

export function FeedbackReceipt({ issue }: { issue: FeedbackIssueReference }) {
  const [copied, setCopied] = useState(false);
  return (
    <span className="mt-2 block text-xs">
      <span className="block">Meldungsreferenz:</span>
      <code className="block break-all select-all">{issue.reference}</code>
      <button
        type="button"
        className="mt-1 underline"
        onClick={() => {
          void navigator.clipboard
            ?.writeText(issue.reference)
            .then(() => setCopied(true))
            .catch(() => setCopied(false));
        }}
      >
        {copied ? "Referenz kopiert" : "Referenz kopieren"}
      </button>
    </span>
  );
}
