import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agentRuntimeState,
  agentWakeupRequests,
  agents,
  companies,
  companySkills,
  costEvents,
  createDb,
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

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres reassignment handoff sweep tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

// An agent that hands its task to another agent from inside its own run stops
// that run before the reassignment commits. The new owner's assignment wake is
// admitted while the outgoing process is still exiting, so it parks as
// `deferred_issue_execution`. The outgoing run is already cancelled, so its
// late finalization does not release the issue again. The periodic stranded
// queue sweep must start the new owner once the old process has exited.
describeEmbeddedPostgres("heartbeat reassignment handoff sweep", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("heartbeat-reassignment-handoff-sweep-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
  }, 60_000);

  afterEach(async () => {
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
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

  async function seedHandoff() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    const outgoingAgentId = await seedAgent(companyId, "Outgoing");
    const nextAgentId = await seedAgent(companyId, "NextOwner");
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Task handed off from inside the outgoing run",
      status: "todo",
      priority: "high",
      assigneeAgentId: nextAgentId,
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
      finishedAt: new Date(Date.now() - 60_000),
      resultJson: {
        reassignmentStopConfirmed: true,
        executionCancellation: { state: "acknowledged", acknowledgedAt: new Date(Date.now() - 60_000).toISOString() },
      },
    });
    const [handoffNote] = await db.insert(issueComments).values({
      companyId,
      issueId,
      authorType: "agent",
      authorAgentId: outgoingAgentId,
      createdByRunId: outgoingRunId,
      body: "Handing this task to NextOwner.",
    }).returning();
    const assignmentWakeId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: assignmentWakeId,
      companyId,
      agentId: nextAgentId,
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      status: "deferred_issue_execution",
      requestedByActorType: "agent",
      requestedByActorId: outgoingAgentId,
      payload: {
        issueId,
        mutation: "update",
        commentId: handoffNote.id,
        interruptedRunId: outgoingRunId,
        executionWait: {
          reason: "execution_recovery",
          message: "Waiting for execution recovery. Your message is saved.",
          recoveryActionId: null,
        },
        _paperclipWakeContext: { issueId, wakeReason: "issue_assigned", wakeCommentIds: [handoffNote.id] },
      },
      requestedAt: new Date(Date.now() - 60_000),
      updatedAt: new Date(Date.now() - 60_000),
    });
    return { companyId, outgoingAgentId, nextAgentId, issueId, outgoingRunId, assignmentWakeId };
  }

  it("starts the new owner whose assignment wake parked behind the outgoing run", async () => {
    const seeded = await seedHandoff();

    await heartbeat.resumeQueuedRuns();

    const [wake] = await db.select().from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, seeded.assignmentWakeId));
    expect(wake.status).not.toBe("deferred_issue_execution");
    expect(wake.runId).not.toBeNull();
    const nextOwnerRuns = await db.select().from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, seeded.companyId),
      eq(heartbeatRuns.agentId, seeded.nextAgentId),
    ));
    expect(nextOwnerRuns).toHaveLength(1);
    expect(nextOwnerRuns[0]!.id).toBe(wake.runId);
    expect(nextOwnerRuns[0]!.contextSnapshot).toMatchObject({ issueId: seeded.issueId });
    // The outgoing agent is not restarted and no recovery is planned for its stop.
    expect(await db.select().from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, seeded.companyId),
      eq(heartbeatRuns.agentId, seeded.outgoingAgentId),
    ))).toHaveLength(1);
    expect(await db.select().from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, seeded.issueId))).toHaveLength(0);

    // Another sweep does not start the assignment a second time. (A
    // missing-comment follow-up for the finished run is separate work.)
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    await heartbeat.resumeQueuedRuns();
    expect(await db.select().from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, seeded.companyId),
      eq(heartbeatRuns.agentId, seeded.nextAgentId),
      sql`${heartbeatRuns.contextSnapshot}->>'wakeReason' = 'issue_assigned'`,
    ))).toHaveLength(1);
  });

  it("keeps the new owner's wake parked while the outgoing process still runs", async () => {
    const seeded = await seedHandoff();
    // This test process stands in for the outgoing provider process.
    await db.update(heartbeatRuns).set({ processPid: process.pid })
      .where(eq(heartbeatRuns.id, seeded.outgoingRunId));

    await heartbeat.resumeQueuedRuns();

    const [wake] = await db.select().from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, seeded.assignmentWakeId));
    expect(wake.status).toBe("deferred_issue_execution");
    expect(await db.select().from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, seeded.companyId),
      eq(heartbeatRuns.agentId, seeded.nextAgentId),
    ))).toHaveLength(0);
  });
});
