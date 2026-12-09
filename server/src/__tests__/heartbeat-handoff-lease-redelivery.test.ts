import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import {
  activityLog,
  agentRuntimeState,
  agentWakeupRequests,
  agents,
  companies,
  companySkills,
  costEvents,
  createDb,
  environmentLeases,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { heartbeatService } from "../services/heartbeat.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

// An agent moves its task to review from inside its own run. The review stage
// hands the task to the reviewer and stops the outgoing run, whose environment
// lease is released a moment later. The reviewer's wake is admitted in that
// window and recorded as skipped (`execution_reconciliation_required`). The
// lease release must deliver that wake again.
describeEmbeddedPostgres("heartbeat handoff wake redelivery after lease release", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("heartbeat-handoff-lease-redelivery-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
  }, 60_000);

  afterEach(async () => {
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    await db.delete(environmentLeases);
    await db.delete(heartbeatRunEvents);
    await db.delete(activityLog);
    await db.delete(costEvents);
    await db.delete(issueComments);
    await db.delete(issueRecoveryActions);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(issues);
    await db.delete(agentRuntimeState);
    await db.delete(agents);
    await db.delete(companySkills);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedAgent(companyId: string, name: string) {
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name,
      role: "engineer",
      status: "idle",
      adapterType: "process",
      adapterConfig: { command: process.execPath, args: ["-e", "process.exit(0)"] },
      runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: true } },
      permissions: {},
    });
    return agentId;
  }

  async function seedReviewHandoff() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    const outgoingAgentId = await seedAgent(companyId, "Builder");
    const reviewerAgentId = await seedAgent(companyId, "Reviewer");
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Task moved to review from inside the builder's run",
      status: "in_review",
      priority: "high",
      assigneeAgentId: reviewerAgentId,
      responsibleUserId: "responsible-user",
    });
    const outgoingRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: outgoingRunId,
      companyId,
      agentId: outgoingAgentId,
      invocationSource: "assignment",
      status: "cancelled",
      errorCode: "issue_reassigned",
      error: "Cancelled before issue reassignment",
      contextSnapshot: { issueId },
      runnerProfileJson: { adapterDispatch: { adapterType: "claude_local" } },
      startedAt: new Date(Date.now() - 10 * 60_000),
      finishedAt: new Date(),
      resultJson: { reassignmentStopConfirmed: true },
    });
    const [lease] = await db.insert(environmentLeases).values({
      companyId,
      issueId,
      heartbeatRunId: outgoingRunId,
      status: "active",
      leasePolicy: "ephemeral",
      provider: "local",
    }).returning();
    return { companyId, outgoingAgentId, reviewerAgentId, issueId, outgoingRunId, leaseId: lease!.id };
  }

  function reviewWake(issueId: string) {
    return {
      source: "assignment" as const,
      triggerDetail: "system" as const,
      reason: "execution_review_requested",
      payload: { issueId, mutation: "update" },
      contextSnapshot: { issueId, taskId: issueId, wakeReason: "execution_review_requested", source: "issue.execution_stage" },
    };
  }

  const reviewerRuns = (companyId: string, agentId: string) => db.select().from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, companyId),
    eq(heartbeatRuns.agentId, agentId),
  ));

  it("delivers the reviewer's skipped wake once the outgoing run releases its lease", async () => {
    const seeded = await seedReviewHandoff();

    expect(await heartbeat.wakeup(seeded.reviewerAgentId, reviewWake(seeded.issueId))).toBeNull();
    const [skipped] = await db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.agentId, seeded.reviewerAgentId),
      eq(agentWakeupRequests.status, "skipped"),
    ));
    expect(skipped?.reason).toBe("execution_reconciliation_required");
    expect(skipped?.payload).toMatchObject({
      handoffRedelivery: { blockerRunId: seeded.outgoingRunId, reason: "execution_review_requested" },
    });
    expect(await reviewerRuns(seeded.companyId, seeded.reviewerAgentId)).toHaveLength(0);

    // The provider finished its cleanup; the run's lease release follows.
    await db.update(environmentLeases).set({ status: "expired", releasedAt: new Date() })
      .where(eq(environmentLeases.id, seeded.leaseId));
    await heartbeat.releaseEnvironmentLeasesForRun({
      runId: seeded.outgoingRunId,
      companyId: seeded.companyId,
      agentId: seeded.outgoingAgentId,
      status: "cancelled",
    });

    const runs = await reviewerRuns(seeded.companyId, seeded.reviewerAgentId);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.contextSnapshot).toMatchObject({
      issueId: seeded.issueId,
      wakeReason: "execution_review_requested",
    });

    // A second release does not deliver the same wake again.
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    await heartbeat.releaseEnvironmentLeasesForRun({
      runId: seeded.outgoingRunId,
      companyId: seeded.companyId,
      agentId: seeded.outgoingAgentId,
      status: "cancelled",
    });
    expect(await db.select().from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, seeded.companyId),
      eq(heartbeatRuns.agentId, seeded.reviewerAgentId),
      sql`${heartbeatRuns.contextSnapshot}->>'wakeReason' = 'execution_review_requested'`,
    ))).toHaveLength(1);
  });

  it("delivers a wake the lease release missed once the scheduler sweeps", async () => {
    const seeded = await seedReviewHandoff();
    expect(await heartbeat.wakeup(seeded.reviewerAgentId, reviewWake(seeded.issueId))).toBeNull();

    // Still held: nothing to deliver yet.
    expect(await heartbeat.redeliverStrandedHandoffWakes({ settleMs: 0 })).toEqual({ runs: 0 });
    expect(await reviewerRuns(seeded.companyId, seeded.reviewerAgentId)).toHaveLength(0);

    // The release ran before the skipped wake was committed, so it delivered
    // nothing; only the lease row shows the release.
    await db.update(environmentLeases).set({ status: "expired", releasedAt: new Date() })
      .where(eq(environmentLeases.id, seeded.leaseId));

    // A receipt younger than the settle window is left to the release path.
    expect(await heartbeat.redeliverStrandedHandoffWakes({ settleMs: 60_000 })).toEqual({ runs: 0 });

    expect(await heartbeat.redeliverStrandedHandoffWakes({ settleMs: 0 })).toEqual({ runs: 1 });
    const runs = await reviewerRuns(seeded.companyId, seeded.reviewerAgentId);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.contextSnapshot).toMatchObject({ wakeReason: "execution_review_requested" });

    // Delivered receipts are not swept again.
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    expect(await heartbeat.redeliverStrandedHandoffWakes({ settleMs: 0 })).toEqual({ runs: 0 });
    expect((await reviewerRuns(seeded.companyId, seeded.reviewerAgentId))
      .filter((run) => (run.contextSnapshot as Record<string, unknown> | null)?.wakeReason === "execution_review_requested"))
      .toHaveLength(1);
  });

  it("starts a redelivered automatic continuation instead of leaving it queued", async () => {
    const seeded = await seedReviewHandoff();
    // The task came back from review: the system asks its owner to continue,
    // naming the reviewer's stopped run as the one it continues.
    expect(await heartbeat.wakeup(seeded.reviewerAgentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_continuation_needed",
      payload: { issueId: seeded.issueId, retryOfRunId: seeded.outgoingRunId },
      requestedByActorType: "system",
      contextSnapshot: {
        issueId: seeded.issueId,
        taskId: seeded.issueId,
        wakeReason: "issue_continuation_needed",
        retryReason: "issue_continuation_needed",
        source: "issue.continuation_recovery",
        retryOfRunId: seeded.outgoingRunId,
      },
    })).toBeNull();

    await db.update(environmentLeases).set({ status: "expired", releasedAt: new Date() })
      .where(eq(environmentLeases.id, seeded.leaseId));
    await heartbeat.releaseEnvironmentLeasesForRun({
      runId: seeded.outgoingRunId,
      companyId: seeded.companyId,
      agentId: seeded.outgoingAgentId,
      status: "cancelled",
    });

    const [queued] = await reviewerRuns(seeded.companyId, seeded.reviewerAgentId);
    expect(queued?.retryOfRunId).toBe(seeded.outgoingRunId);

    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    await heartbeat.resumeQueuedRuns();
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    const [after] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, queued!.id));
    expect(after?.status).not.toBe("queued");
    expect(after?.startedAt).not.toBeNull();
  });

  it("does not wake an agent that no longer owns the task", async () => {
    const seeded = await seedReviewHandoff();
    expect(await heartbeat.wakeup(seeded.reviewerAgentId, reviewWake(seeded.issueId))).toBeNull();
    await db.update(issues).set({ assigneeAgentId: seeded.outgoingAgentId }).where(eq(issues.id, seeded.issueId));
    await db.update(environmentLeases).set({ status: "expired", releasedAt: new Date() })
      .where(eq(environmentLeases.id, seeded.leaseId));

    await heartbeat.releaseEnvironmentLeasesForRun({
      runId: seeded.outgoingRunId,
      companyId: seeded.companyId,
      agentId: seeded.outgoingAgentId,
      status: "cancelled",
    });

    expect(await reviewerRuns(seeded.companyId, seeded.reviewerAgentId)).toHaveLength(0);
  });

  it("does not attach a redelivery receipt when the agent's own run holds the lease", async () => {
    const seeded = await seedReviewHandoff();
    await db.update(issues).set({ assigneeAgentId: seeded.outgoingAgentId }).where(eq(issues.id, seeded.issueId));

    expect(await heartbeat.wakeup(seeded.outgoingAgentId, reviewWake(seeded.issueId))).toBeNull();
    const [skipped] = await db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.agentId, seeded.outgoingAgentId),
      eq(agentWakeupRequests.status, "skipped"),
    ));
    expect(skipped?.reason).toBe("execution_reconciliation_required");
    expect(parseObjectKeys(skipped?.payload)).not.toContain("handoffRedelivery");
  });
});

function parseObjectKeys(value: unknown) {
  return value && typeof value === "object" ? Object.keys(value) : [];
}
