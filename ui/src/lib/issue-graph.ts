import type { IssueRelationIssueSummary, IssueStatus } from "@paperclipai/shared";

/**
 * Builds and lays out a dependency graph of tasks for the Tasks page graph view.
 *
 * Two edge kinds are drawn:
 * - `parent`: structural parent → child (`issues.parent_id`).
 * - `blocks`: blocker → blocked task (`issue_relations` type `blocks`, read from `blockedBy`).
 *
 * The layout is a small layered (Sugiyama-style) layout with no external dependency:
 * each weakly connected component is layered by longest path, ordered by barycenter
 * sweeps, then components are packed into rows.
 */

export type IssueGraphEdgeKind = "parent" | "blocks";

/** Minimal issue shape the graph needs. Works with both full and compact issues. */
export interface IssueGraphSourceIssue {
  id: string;
  identifier: string | null;
  title: string;
  status: IssueStatus;
  parentId: string | null;
  blockedBy?: IssueRelationIssueSummary[];
}

export interface IssueGraphNodeData<T extends IssueGraphSourceIssue = IssueGraphSourceIssue> {
  id: string;
  /** The issue when it is part of the current view. */
  issue: T | null;
  /** A blocker outside the current view (filtered out, other project, or not readable). */
  external: {
    identifier: string | null;
    title: string | null;
    status: IssueStatus | null;
    locked: boolean;
  } | null;
}

export interface IssueGraphEdge {
  id: string;
  kind: IssueGraphEdgeKind;
  from: string;
  to: string;
  /** For `blocks` edges: the blocker is done or cancelled, so the edge no longer blocks. */
  resolved: boolean;
}

export interface IssueGraph<T extends IssueGraphSourceIssue = IssueGraphSourceIssue> {
  nodes: IssueGraphNodeData<T>[];
  edges: IssueGraphEdge[];
  /** Issues hidden because they have no relation to anything else in view. */
  hiddenUnrelatedCount: number;
}

export interface BuildIssueGraphOptions {
  /** Keep tasks that have no parent/child/blocker edge in view. */
  includeUnrelated: boolean;
  /** Add nodes for blockers that are outside the current view. */
  includeExternalBlockers: boolean;
}

const RESOLVED_STATUSES: ReadonlySet<IssueStatus> = new Set<IssueStatus>(["done", "cancelled"]);

function isLockedStub(summary: IssueRelationIssueSummary): boolean {
  return (summary as { locked?: unknown }).locked === true;
}

export function buildIssueGraph<T extends IssueGraphSourceIssue>(
  issues: readonly T[],
  options: BuildIssueGraphOptions,
): IssueGraph<T> {
  const issueById = new Map<string, T>();
  for (const issue of issues) issueById.set(issue.id, issue);

  const edges: IssueGraphEdge[] = [];
  const edgeKeys = new Set<string>();
  const externalById = new Map<string, NonNullable<IssueGraphNodeData["external"]>>();

  const addEdge = (kind: IssueGraphEdgeKind, from: string, to: string, resolved: boolean) => {
    if (from === to) return;
    const id = `${kind}:${from}->${to}`;
    if (edgeKeys.has(id)) return;
    edgeKeys.add(id);
    edges.push({ id, kind, from, to, resolved });
  };

  for (const issue of issues) {
    if (issue.parentId && issueById.has(issue.parentId)) {
      addEdge("parent", issue.parentId, issue.id, false);
    }
    for (const blocker of issue.blockedBy ?? []) {
      const inView = issueById.get(blocker.id);
      if (inView) {
        addEdge("blocks", blocker.id, issue.id, RESOLVED_STATUSES.has(inView.status));
        continue;
      }
      if (!options.includeExternalBlockers) continue;
      const locked = isLockedStub(blocker);
      if (!externalById.has(blocker.id)) {
        externalById.set(blocker.id, {
          identifier: blocker.identifier ?? null,
          title: locked ? null : blocker.title ?? null,
          status: locked ? null : blocker.status ?? null,
          locked,
        });
      }
      const status = locked ? null : blocker.status ?? null;
      addEdge("blocks", blocker.id, issue.id, status !== null && RESOLVED_STATUSES.has(status));
    }
  }

  const connected = new Set<string>();
  for (const edge of edges) {
    connected.add(edge.from);
    connected.add(edge.to);
  }

  const nodes: IssueGraphNodeData<T>[] = [];
  let hiddenUnrelatedCount = 0;
  for (const issue of issues) {
    if (!options.includeUnrelated && !connected.has(issue.id)) {
      hiddenUnrelatedCount += 1;
      continue;
    }
    nodes.push({ id: issue.id, issue, external: null });
  }
  for (const [id, external] of externalById) {
    nodes.push({ id, issue: null, external });
  }

  return { nodes, edges, hiddenUnrelatedCount };
}

/* ── Layout ── */

export interface IssueGraphLayoutOptions {
  nodeWidth: number;
  nodeHeight: number;
  columnGap: number;
  layerGap: number;
  componentGap: number;
  /** Width reserved in a layer for a long edge passing through it. */
  waypointWidth: number;
  /** Components wrap to a new row once a row grows past this width. */
  maxRowWidth: number;
}

export const DEFAULT_ISSUE_GRAPH_LAYOUT: IssueGraphLayoutOptions = {
  nodeWidth: 232,
  nodeHeight: 68,
  columnGap: 28,
  layerGap: 64,
  componentGap: 72,
  waypointWidth: 12,
  maxRowWidth: 2400,
};

export interface IssueGraphPoint {
  x: number;
  y: number;
}

export interface IssueGraphLaidOutNode<T extends IssueGraphSourceIssue = IssueGraphSourceIssue>
  extends IssueGraphNodeData<T> {
  /** Top-left corner. */
  x: number;
  y: number;
  layer: number;
}

export interface IssueGraphLaidOutEdge extends IssueGraphEdge {
  /** Edge goes against the layer order (part of a cycle). */
  reversed: boolean;
  /**
   * Route from the source anchor to the target anchor. Edges that span several layers pass
   * through reserved waypoint slots, entering and leaving each intermediate layer vertically,
   * so they never cross a task card.
   */
  points: IssueGraphPoint[];
}

export interface IssueGraphLayout<T extends IssueGraphSourceIssue = IssueGraphSourceIssue> {
  nodes: IssueGraphLaidOutNode<T>[];
  edges: IssueGraphLaidOutEdge[];
  width: number;
  height: number;
}

const BARYCENTER_SWEEPS = 4;

function weaklyConnectedComponents(nodeIds: string[], edges: readonly IssueGraphEdge[]): string[][] {
  const parent = new Map<string, string>();
  for (const id of nodeIds) parent.set(id, id);
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root)!;
    let cursor = id;
    while (parent.get(cursor) !== root) {
      const next = parent.get(cursor)!;
      parent.set(cursor, root);
      cursor = next;
    }
    return root;
  };
  for (const edge of edges) {
    if (!parent.has(edge.from) || !parent.has(edge.to)) continue;
    const a = find(edge.from);
    const b = find(edge.to);
    if (a !== b) parent.set(a, b);
  }
  const groups = new Map<string, string[]>();
  for (const id of nodeIds) {
    const root = find(id);
    const group = groups.get(root) ?? [];
    group.push(id);
    groups.set(root, group);
  }
  return [...groups.values()];
}

/**
 * Assigns each node a layer by longest path from a source. Edges that would close a cycle
 * are ignored for layering (found by DFS in input order) and reported as back edges.
 */
function assignLayers(
  nodeIds: string[],
  edges: readonly IssueGraphEdge[],
): { layerById: Map<string, number>; backEdgeIds: Set<string> } {
  const outgoing = new Map<string, IssueGraphEdge[]>();
  for (const id of nodeIds) outgoing.set(id, []);
  for (const edge of edges) outgoing.get(edge.from)?.push(edge);

  const backEdgeIds = new Set<string>();
  const state = new Map<string, 0 | 1 | 2>();
  for (const start of nodeIds) {
    if (state.get(start)) continue;
    // Iterative DFS so deep task chains cannot overflow the stack.
    const stack: Array<{ id: string; index: number }> = [{ id: start, index: 0 }];
    state.set(start, 1);
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      const out = outgoing.get(frame.id) ?? [];
      if (frame.index >= out.length) {
        state.set(frame.id, 2);
        stack.pop();
        continue;
      }
      const edge = out[frame.index]!;
      frame.index += 1;
      const targetState = state.get(edge.to) ?? 0;
      if (targetState === 1) {
        backEdgeIds.add(edge.id);
      } else if (targetState === 0) {
        state.set(edge.to, 1);
        stack.push({ id: edge.to, index: 0 });
      }
    }
  }

  const indegree = new Map<string, number>();
  for (const id of nodeIds) indegree.set(id, 0);
  const forward = edges.filter((edge) => !backEdgeIds.has(edge.id) && indegree.has(edge.from) && indegree.has(edge.to));
  for (const edge of forward) indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1);
  const forwardOut = new Map<string, string[]>();
  for (const edge of forward) {
    const list = forwardOut.get(edge.from) ?? [];
    list.push(edge.to);
    forwardOut.set(edge.from, list);
  }

  const layerById = new Map<string, number>();
  const queue = nodeIds.filter((id) => indegree.get(id) === 0);
  for (const id of queue) layerById.set(id, 0);
  for (let head = 0; head < queue.length; head += 1) {
    const id = queue[head]!;
    const layer = layerById.get(id) ?? 0;
    for (const next of forwardOut.get(id) ?? []) {
      layerById.set(next, Math.max(layerById.get(next) ?? 0, layer + 1));
      const remaining = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, remaining);
      if (remaining === 0) queue.push(next);
    }
  }
  return { layerById, backEdgeIds };
}

/** A pair of slots on adjacent layers, `upper` on the lower-numbered layer. */
interface LayerLink {
  upper: string;
  lower: string;
}

function orderLayers(layers: string[][], links: readonly LayerLink[]): string[][] {
  const up = new Map<string, string[]>();
  const down = new Map<string, string[]>();
  for (const { upper, lower } of links) {
    (down.get(upper) ?? down.set(upper, []).get(upper)!).push(lower);
    (up.get(lower) ?? up.set(lower, []).get(lower)!).push(upper);
  }

  const ordered = layers.map((layer) => [...layer]);
  const positionOf = new Map<string, number>();
  const refreshPositions = (layer: string[]) => layer.forEach((id, index) => positionOf.set(id, index));
  ordered.forEach(refreshPositions);

  const sortByBarycenter = (layer: string[], neighbors: Map<string, string[]>) => {
    const keyed = layer.map((id, index) => {
      const adjacent = neighbors.get(id) ?? [];
      if (adjacent.length === 0) return { id, key: index };
      const sum = adjacent.reduce((total, other) => total + (positionOf.get(other) ?? 0), 0);
      return { id, key: sum / adjacent.length };
    });
    keyed.sort((a, b) => a.key - b.key);
    keyed.forEach((entry, index) => {
      layer[index] = entry.id;
    });
    refreshPositions(layer);
  };

  for (let sweep = 0; sweep < BARYCENTER_SWEEPS; sweep += 1) {
    for (let i = 1; i < ordered.length; i += 1) sortByBarycenter(ordered[i]!, up);
    for (let i = ordered.length - 2; i >= 0; i -= 1) sortByBarycenter(ordered[i]!, down);
  }
  return ordered;
}

function waypointId(edgeId: string, layer: number): string {
  return `${edgeId}#${layer}`;
}

export function layoutIssueGraph<T extends IssueGraphSourceIssue>(
  graph: Pick<IssueGraph<T>, "nodes" | "edges">,
  options: IssueGraphLayoutOptions = DEFAULT_ISSUE_GRAPH_LAYOUT,
): IssueGraphLayout<T> {
  const { nodeWidth, nodeHeight, columnGap, layerGap, componentGap, waypointWidth, maxRowWidth } = options;
  const nodeIds = graph.nodes.map((node) => node.id);
  const nodeIdSet = new Set(nodeIds);
  const edges = graph.edges.filter((edge) => nodeIdSet.has(edge.from) && nodeIdSet.has(edge.to));
  const { layerById, backEdgeIds } = assignLayers(nodeIds, edges);

  // Split every edge into links between adjacent layers, reserving a waypoint slot on each
  // layer it passes through. Back edges run upward, so their chain is walked bottom to top.
  const slotLayer = new Map<string, number>(layerById);
  const waypointsByEdge = new Map<string, string[]>();
  const links: LayerLink[] = [];
  for (const edge of edges) {
    const fromLayer = layerById.get(edge.from) ?? 0;
    const toLayer = layerById.get(edge.to) ?? 0;
    const step = toLayer >= fromLayer ? 1 : -1;
    const chain = [edge.from];
    const waypoints: string[] = [];
    for (let layer = fromLayer + step; layer !== toLayer; layer += step) {
      const id = waypointId(edge.id, layer);
      slotLayer.set(id, layer);
      waypoints.push(id);
      chain.push(id);
    }
    chain.push(edge.to);
    waypointsByEdge.set(edge.id, waypoints);
    for (let i = 1; i < chain.length; i += 1) {
      const a = chain[i - 1]!;
      const b = chain[i]!;
      links.push((slotLayer.get(a) ?? 0) < (slotLayer.get(b) ?? 0) ? { upper: a, lower: b } : { upper: b, lower: a });
    }
  }

  // Bigger components first so the main work trees sit at the top-left.
  const components = weaklyConnectedComponents(nodeIds, edges).sort((a, b) => b.length - a.length);
  const componentOf = new Map<string, number>();
  components.forEach((component, index) => component.forEach((id) => componentOf.set(id, index)));
  const componentSlots = components.map((component) => [...component]);
  for (const edge of edges) {
    componentSlots[componentOf.get(edge.from) ?? 0]!.push(...(waypointsByEdge.get(edge.id) ?? []));
  }

  const slotWidth = (id: string) => (nodeIdSet.has(id) ? nodeWidth : waypointWidth);
  const layerSpan = (layer: string[]) =>
    layer.reduce((total, id) => total + slotWidth(id), 0) + Math.max(layer.length - 1, 0) * columnGap;

  const positionById = new Map<string, IssueGraphPoint>();
  let cursorX = 0;
  let cursorY = 0;
  let rowHeight = 0;
  let totalWidth = 0;

  componentSlots.forEach((slots) => {
    const layerCount = Math.max(...slots.map((id) => slotLayer.get(id) ?? 0)) + 1;
    const layers: string[][] = Array.from({ length: layerCount }, () => []);
    for (const id of slots) layers[slotLayer.get(id) ?? 0]!.push(id);
    const ordered = orderLayers(layers, links);

    const componentWidth = Math.max(...ordered.map(layerSpan));
    const componentHeight = layerCount * nodeHeight + (layerCount - 1) * layerGap;

    if (cursorX > 0 && cursorX + componentWidth > maxRowWidth) {
      cursorX = 0;
      cursorY += rowHeight + componentGap;
      rowHeight = 0;
    }

    ordered.forEach((layer, layerIndex) => {
      let x = cursorX + (componentWidth - layerSpan(layer)) / 2;
      for (const id of layer) {
        positionById.set(id, { x, y: cursorY + layerIndex * (nodeHeight + layerGap) });
        x += slotWidth(id) + columnGap;
      }
    });

    cursorX += componentWidth + componentGap;
    rowHeight = Math.max(rowHeight, componentHeight);
    totalWidth = Math.max(totalWidth, cursorX - componentGap);
  });

  const nodes: IssueGraphLaidOutNode<T>[] = graph.nodes.map((node) => {
    const position = positionById.get(node.id) ?? { x: 0, y: 0 };
    return { ...node, x: position.x, y: position.y, layer: layerById.get(node.id) ?? 0 };
  });

  const laidOutEdges: IssueGraphLaidOutEdge[] = edges.map((edge) => {
    const from = positionById.get(edge.from)!;
    const to = positionById.get(edge.to)!;
    const reversed = backEdgeIds.has(edge.id) || (layerById.get(edge.from) ?? 0) > (layerById.get(edge.to) ?? 0);
    const points: IssueGraphPoint[] = [
      { x: from.x + nodeWidth / 2, y: reversed ? from.y : from.y + nodeHeight },
    ];
    for (const id of waypointsByEdge.get(edge.id) ?? []) {
      const slot = positionById.get(id)!;
      const centerX = slot.x + waypointWidth / 2;
      const top = { x: centerX, y: slot.y };
      const bottom = { x: centerX, y: slot.y + nodeHeight };
      points.push(...(reversed ? [bottom, top] : [top, bottom]));
    }
    points.push({ x: to.x + nodeWidth / 2, y: reversed ? to.y + nodeHeight : to.y });
    return { ...edge, reversed, points };
  });

  return {
    nodes,
    edges: laidOutEdges,
    width: Math.max(totalWidth, 0),
    height: components.length > 0 ? cursorY + rowHeight : 0,
  };
}

/**
 * SVG path through an edge's points: vertical runs through waypoint slots are straight,
 * every hop between layers is a cubic curve with vertical tangents.
 */
export function issueGraphEdgePath(points: readonly IssueGraphPoint[]): string {
  if (points.length === 0) return "";
  const [first, ...rest] = points;
  const parts = [`M ${first!.x} ${first!.y}`];
  let previous = first!;
  for (const point of rest) {
    if (point.x === previous.x) {
      parts.push(`L ${point.x} ${point.y}`);
    } else {
      const midY = (previous.y + point.y) / 2;
      parts.push(`C ${previous.x} ${midY}, ${point.x} ${midY}, ${point.x} ${point.y}`);
    }
    previous = point;
  }
  return parts.join(" ");
}

/** Ids of every node reachable from `id` along edges in either direction, one hop. */
export function adjacentIssueGraphIds(edges: readonly IssueGraphEdge[], id: string): Set<string> {
  const result = new Set<string>([id]);
  for (const edge of edges) {
    if (edge.from === id) result.add(edge.to);
    if (edge.to === id) result.add(edge.from);
  }
  return result;
}
