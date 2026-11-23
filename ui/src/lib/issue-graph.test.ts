import { describe, expect, it } from "vitest";
import type { IssueRelationIssueSummary, IssueStatus } from "@paperclipai/shared";
import {
  adjacentIssueGraphIds,
  buildIssueGraph,
  DEFAULT_ISSUE_GRAPH_LAYOUT,
  issueGraphEdgePath,
  layoutIssueGraph,
  type IssueGraphSourceIssue,
} from "./issue-graph";

function summary(id: string, status: IssueStatus = "todo"): IssueRelationIssueSummary {
  return {
    id,
    identifier: id.toUpperCase(),
    title: `Issue ${id}`,
    status,
    priority: "medium",
    assigneeAgentId: null,
    assigneeUserId: null,
  };
}

function issue(
  id: string,
  options: { parentId?: string | null; status?: IssueStatus; blockedBy?: IssueRelationIssueSummary[] } = {},
): IssueGraphSourceIssue {
  return {
    id,
    identifier: id.toUpperCase(),
    title: `Issue ${id}`,
    status: options.status ?? "todo",
    parentId: options.parentId ?? null,
    blockedBy: options.blockedBy,
  };
}

const ALL = { includeUnrelated: true, includeExternalBlockers: true };

describe("buildIssueGraph", () => {
  it("creates parent and blocker edges between issues in view", () => {
    const graph = buildIssueGraph(
      [
        issue("a"),
        issue("b", { parentId: "a" }),
        issue("c", { parentId: "a", blockedBy: [summary("b")] }),
      ],
      ALL,
    );

    expect(graph.edges.map((edge) => edge.id).sort()).toEqual([
      "blocks:b->c",
      "parent:a->b",
      "parent:a->c",
    ]);
    expect(graph.nodes.map((node) => node.id)).toEqual(["a", "b", "c"]);
  });

  it("marks blocker edges resolved when the blocker is done or cancelled", () => {
    const graph = buildIssueGraph(
      [
        issue("done", { status: "done" }),
        issue("open"),
        issue("x", { blockedBy: [summary("done", "done"), summary("open")] }),
      ],
      ALL,
    );

    expect(graph.edges.find((edge) => edge.from === "done")?.resolved).toBe(true);
    expect(graph.edges.find((edge) => edge.from === "open")?.resolved).toBe(false);
  });

  it("hides unrelated issues when asked and reports how many were hidden", () => {
    const graph = buildIssueGraph(
      [issue("a"), issue("b", { parentId: "a" }), issue("lonely")],
      { includeUnrelated: false, includeExternalBlockers: true },
    );

    expect(graph.nodes.map((node) => node.id)).toEqual(["a", "b"]);
    expect(graph.hiddenUnrelatedCount).toBe(1);
  });

  it("adds external nodes for blockers outside the view, including locked stubs", () => {
    const locked = { id: "secret", identifier: "SEC-1", locked: true } as unknown as IssueRelationIssueSummary;
    const graph = buildIssueGraph(
      [issue("a", { blockedBy: [summary("outside", "in_progress"), locked] })],
      ALL,
    );

    const outside = graph.nodes.find((node) => node.id === "outside");
    const secret = graph.nodes.find((node) => node.id === "secret");
    expect(outside?.external).toEqual({
      identifier: "OUTSIDE",
      title: "Issue outside",
      status: "in_progress",
      locked: false,
    });
    expect(secret?.external).toEqual({ identifier: "SEC-1", title: null, status: null, locked: true });
    expect(graph.edges.map((edge) => edge.id).sort()).toEqual(["blocks:outside->a", "blocks:secret->a"]);
  });

  it("drops external blockers and their edges when external nodes are off", () => {
    const graph = buildIssueGraph(
      [issue("a", { blockedBy: [summary("outside")] })],
      { includeUnrelated: false, includeExternalBlockers: false },
    );

    expect(graph.nodes).toEqual([]);
    expect(graph.edges).toEqual([]);
    expect(graph.hiddenUnrelatedCount).toBe(1);
  });

  it("ignores parents that are not in view", () => {
    const graph = buildIssueGraph([issue("child", { parentId: "missing" })], ALL);
    expect(graph.edges).toEqual([]);
  });
});

describe("layoutIssueGraph", () => {
  const { nodeHeight, layerGap } = DEFAULT_ISSUE_GRAPH_LAYOUT;
  const layerStep = nodeHeight + layerGap;

  it("places children and blocked tasks on lower layers than their sources", () => {
    const layout = layoutIssueGraph(
      buildIssueGraph(
        [
          issue("root"),
          issue("child", { parentId: "root" }),
          issue("after", { blockedBy: [summary("child")] }),
        ],
        ALL,
      ),
    );
    const byId = new Map(layout.nodes.map((node) => [node.id, node]));

    expect(byId.get("root")?.layer).toBe(0);
    expect(byId.get("child")?.layer).toBe(1);
    expect(byId.get("after")?.layer).toBe(2);
    expect(byId.get("after")!.y - byId.get("root")!.y).toBe(2 * layerStep);
    expect(layout.edges.every((edge) => !edge.reversed)).toBe(true);
  });

  it("uses the longest path so a task sits below every blocker", () => {
    const layout = layoutIssueGraph(
      buildIssueGraph(
        [
          issue("a"),
          issue("b", { blockedBy: [summary("a")] }),
          issue("c", { blockedBy: [summary("a"), summary("b")] }),
        ],
        ALL,
      ),
    );
    const byId = new Map(layout.nodes.map((node) => [node.id, node]));
    expect(byId.get("c")?.layer).toBe(2);
  });

  it("survives blocker cycles and flags the closing edge as reversed", () => {
    const layout = layoutIssueGraph(
      buildIssueGraph(
        [
          issue("a", { blockedBy: [summary("b")] }),
          issue("b", { blockedBy: [summary("a")] }),
        ],
        ALL,
      ),
    );

    expect(layout.nodes).toHaveLength(2);
    expect(layout.edges.filter((edge) => edge.reversed)).toHaveLength(1);
    expect(new Set(layout.nodes.map((node) => node.layer))).toEqual(new Set([0, 1]));
  });

  it("lays out separate components without overlap", () => {
    const layout = layoutIssueGraph(
      buildIssueGraph(
        [
          issue("a"),
          issue("a1", { parentId: "a" }),
          issue("a2", { parentId: "a" }),
          issue("b"),
          issue("b1", { parentId: "b" }),
        ],
        ALL,
      ),
    );
    const { nodeWidth } = DEFAULT_ISSUE_GRAPH_LAYOUT;
    const boxes = layout.nodes.map((node) => ({ id: node.id, x: node.x, y: node.y }));
    for (let i = 0; i < boxes.length; i += 1) {
      for (let j = i + 1; j < boxes.length; j += 1) {
        const a = boxes[i]!;
        const b = boxes[j]!;
        const overlaps = Math.abs(a.x - b.x) < nodeWidth && Math.abs(a.y - b.y) < nodeHeight;
        expect(overlaps, `${a.id} overlaps ${b.id}`).toBe(false);
      }
    }
    expect(layout.width).toBeGreaterThan(2 * nodeWidth);
    expect(layout.height).toBe(nodeHeight + layerStep);
  });

  it("routes edges that skip layers through waypoints that never cross a task card", () => {
    // root → a → b → c is the spine; root → c skips two layers.
    const layout = layoutIssueGraph(
      buildIssueGraph(
        [
          issue("root"),
          issue("a", { parentId: "root" }),
          issue("b", { parentId: "a" }),
          issue("c", { parentId: "b", blockedBy: [summary("root")] }),
        ],
        ALL,
      ),
    );
    const { nodeWidth } = DEFAULT_ISSUE_GRAPH_LAYOUT;
    const longEdge = layout.edges.find((edge) => edge.id === "blocks:root->c")!;
    // Two intermediate layers, each entered at the top and left at the bottom.
    expect(longEdge.points).toHaveLength(6);

    const inside = (point: { x: number; y: number }) =>
      layout.nodes.some((node) =>
        point.x > node.x && point.x < node.x + nodeWidth && point.y > node.y && point.y < node.y + nodeHeight);
    for (const edge of layout.edges) {
      for (let i = 1; i < edge.points.length; i += 1) {
        const a = edge.points[i - 1]!;
        const b = edge.points[i]!;
        // Sample each segment; vertical waypoint runs are straight lines.
        for (let t = 0.1; t < 1; t += 0.1) {
          expect(inside({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }), `${edge.id} crosses a card`).toBe(false);
        }
      }
    }
    expect(issueGraphEdgePath(longEdge.points)).toMatch(/^M [\d.]+ [\d.]+ /);
  });

  it("builds straight runs and vertical-tangent curves in edge paths", () => {
    expect(issueGraphEdgePath([{ x: 0, y: 0 }, { x: 0, y: 10 }, { x: 20, y: 30 }])).toBe(
      "M 0 0 L 0 10 C 0 20, 20 20, 20 30",
    );
    expect(issueGraphEdgePath([])).toBe("");
  });

  it("returns an empty layout for an empty graph", () => {
    expect(layoutIssueGraph({ nodes: [], edges: [] })).toEqual({ nodes: [], edges: [], width: 0, height: 0 });
  });

  it("handles long chains without recursion limits", () => {
    const issues = Array.from({ length: 3000 }, (_, index) =>
      issue(`n${index}`, { parentId: index === 0 ? null : `n${index - 1}` }),
    );
    const layout = layoutIssueGraph(buildIssueGraph(issues, ALL));
    expect(layout.nodes.find((node) => node.id === "n2999")?.layer).toBe(2999);
  });
});

describe("adjacentIssueGraphIds", () => {
  it("returns the node and its direct neighbours in both directions", () => {
    const graph = buildIssueGraph(
      [issue("a"), issue("b", { parentId: "a" }), issue("c", { blockedBy: [summary("b")] }), issue("d")],
      ALL,
    );
    expect(adjacentIssueGraphIds(graph.edges, "b")).toEqual(new Set(["a", "b", "c"]));
  });
});
