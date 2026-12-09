import { describe, expect, it } from "vitest";
import { shouldQueueFollowupForRunningIssueWake } from "../services/heartbeat.ts";

describe("shouldQueueFollowupForRunningIssueWake", () => {
  it("preserves a deferred fallback while the source turn is still running", () => {
    expect(shouldQueueFollowupForRunningIssueWake({
      contextSnapshot: {
        wakeReason: "issue_commented",
        interactionId: "00000000-0000-4000-8000-000000000001",
        interactionStatus: "accepted",
      },
      wakeCommentId: null,
    })).toBe(true);
  });

  it.each(["decision_decided", "decision_expired", "decision_cancelled"])(
    "runs an owner decision continuation (%s) after the running turn instead of merging it",
    (wakeReason) => {
      expect(shouldQueueFollowupForRunningIssueWake({
        contextSnapshot: { wakeReason, decisionId: "00000000-0000-4000-8000-000000000002" },
        wakeCommentId: null,
      })).toBe(true);
    },
  );

  it("still coalesces a generic issue wake without new input", () => {
    expect(shouldQueueFollowupForRunningIssueWake({
      contextSnapshot: { wakeReason: "issue_commented" },
      wakeCommentId: null,
    })).toBe(false);
  });
});
