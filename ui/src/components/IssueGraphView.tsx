import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import type { IssueStatus } from "@paperclipai/shared";
import { Lock, Maximize2, Minus, Plus } from "lucide-react";
import { Link } from "@/lib/router";
import { Button } from "@/components/ui/button";
import {
  adjacentIssueGraphIds,
  buildIssueGraph,
  DEFAULT_ISSUE_GRAPH_LAYOUT,
  issueGraphEdgePath,
  layoutIssueGraph,
  type IssueGraphLaidOutEdge,
  type IssueGraphLaidOutNode,
  type IssueGraphSourceIssue,
} from "../lib/issue-graph";
import { cn } from "../lib/utils";
import { StatusIcon } from "./StatusIcon";

const MIN_SCALE = 0.2;
const MAX_SCALE = 2;
const ZOOM_STEP = 1.2;
// One mouse-wheel notch (deltaY ≈ 100) zooms by about 1.2×; trackpad pinches send small deltas.
const WHEEL_ZOOM_SENSITIVITY = 0.002;
const FIT_PADDING = 32;
const DRAG_CLICK_TOLERANCE = 4;
const VIEWPORT_HEIGHT = "70vh";

const TERMINAL_STATUSES: ReadonlySet<IssueStatus> = new Set<IssueStatus>(["done", "cancelled"]);

export interface IssueGraphViewIssue extends IssueGraphSourceIssue {
  assigneeAgentId?: string | null;
}

export interface IssueGraphViewProps<T extends IssueGraphViewIssue> {
  issues: readonly T[];
  agents?: ReadonlyArray<{ id: string; name: string }>;
  liveIssueIds?: Set<string>;
}

interface Viewport {
  x: number;
  y: number;
  scale: number;
}

function clampScale(scale: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
}

function edgeTone(edge: IssueGraphLaidOutEdge): "parent" | "blocking" | "resolved" {
  if (edge.kind === "parent") return "parent";
  return edge.resolved ? "resolved" : "blocking";
}

/**
 * Pan/zoom graph of the tasks in view: parent → child links and blocker → blocked links.
 * Drag to pan, scroll to pan, Ctrl/⌘ + scroll (or pinch) to zoom, click a task to open it.
 */
export function IssueGraphView<T extends IssueGraphViewIssue>({ issues, agents, liveIssueIds }: IssueGraphViewProps<T>) {
  const [includeUnrelated, setIncludeUnrelated] = useState(false);
  const [includeExternalBlockers, setIncludeExternalBlockers] = useState(true);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [viewport, setViewport] = useState<Viewport>({ x: 0, y: 0, scale: 1 });
  const containerRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; originX: number; originY: number; moved: boolean } | null>(null);
  const suppressClickRef = useRef(false);

  const graph = useMemo(
    () => buildIssueGraph(issues, { includeUnrelated, includeExternalBlockers }),
    [includeExternalBlockers, includeUnrelated, issues],
  );
  const layout = useMemo(() => layoutIssueGraph(graph), [graph]);
  const highlighted = useMemo(
    () => (hoveredId ? adjacentIssueGraphIds(graph.edges, hoveredId) : null),
    [graph.edges, hoveredId],
  );
  const agentNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const agent of agents ?? []) map.set(agent.id, agent.name);
    return map;
  }, [agents]);

  const fitToView = useCallback(() => {
    const container = containerRef.current;
    if (!container || layout.width === 0 || layout.height === 0) {
      setViewport({ x: FIT_PADDING, y: FIT_PADDING, scale: 1 });
      return;
    }
    const availableWidth = Math.max(container.clientWidth - FIT_PADDING * 2, 1);
    const availableHeight = Math.max(container.clientHeight - FIT_PADDING * 2, 1);
    const scale = clampScale(Math.min(1, availableWidth / layout.width, availableHeight / layout.height));
    setViewport({
      x: (container.clientWidth - layout.width * scale) / 2,
      y: Math.max(FIT_PADDING, (container.clientHeight - layout.height * scale) / 2),
      scale,
    });
  }, [layout.height, layout.width]);

  // Re-fit whenever the set of nodes changes shape (filters, toggles, new tasks).
  useLayoutEffect(() => {
    fitToView();
  }, [fitToView]);

  const zoomAt = useCallback((factor: number, clientX?: number, clientY?: number) => {
    const container = containerRef.current;
    setViewport((current) => {
      const scale = clampScale(current.scale * factor);
      if (!container || scale === current.scale) return { ...current, scale };
      const rect = container.getBoundingClientRect();
      const anchorX = (clientX ?? rect.left + rect.width / 2) - rect.left;
      const anchorY = (clientY ?? rect.top + rect.height / 2) - rect.top;
      const ratio = scale / current.scale;
      return {
        scale,
        x: anchorX - (anchorX - current.x) * ratio,
        y: anchorY - (anchorY - current.y) * ratio,
      };
    });
  }, []);

  // Wheel needs a non-passive listener so the page does not scroll under the graph.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      if (event.ctrlKey || event.metaKey) {
        zoomAt(Math.exp(-event.deltaY * WHEEL_ZOOM_SENSITIVITY), event.clientX, event.clientY);
        return;
      }
      setViewport((current) => ({ ...current, x: current.x - event.deltaX, y: current.y - event.deltaY }));
    };
    container.addEventListener("wheel", onWheel, { passive: false });
    return () => container.removeEventListener("wheel", onWheel);
  }, [zoomAt]);

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: viewport.x,
      originY: viewport.y,
      moved: false,
    };
    suppressClickRef.current = false;
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) < DRAG_CLICK_TOLERANCE) return;
    if (!drag.moved) {
      drag.moved = true;
      event.currentTarget.setPointerCapture(event.pointerId);
    }
    setViewport((current) => ({ ...current, x: drag.originX + dx, y: drag.originY + dy }));
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    suppressClickRef.current = drag.moved;
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const blockingEdgeCount = graph.edges.filter((edge) => edge.kind === "blocks").length;
  const parentEdgeCount = graph.edges.length - blockingEdgeCount;
  const { nodeWidth, nodeHeight } = DEFAULT_ISSUE_GRAPH_LAYOUT;

  return (
    <div className="space-y-2" data-testid="issue-graph-view">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted-foreground">
        <span>
          {graph.nodes.length} {graph.nodes.length === 1 ? "task" : "tasks"} · {parentEdgeCount} subtask{" "}
          {parentEdgeCount === 1 ? "link" : "links"} · {blockingEdgeCount} blocking{" "}
          {blockingEdgeCount === 1 ? "link" : "links"}
        </span>
        <span className="flex items-center gap-1.5" aria-hidden="true">
          <svg className="text-muted-foreground" width="24" height="8" viewBox="0 0 24 8">
            <line x1="0" y1="4" x2="24" y2="4" stroke="currentColor" strokeWidth="1.5" />
          </svg>
          Parent → subtask
        </span>
        <span className="flex items-center gap-1.5" aria-hidden="true">
          <svg className="text-destructive" width="24" height="8" viewBox="0 0 24 8">
            <line x1="0" y1="4" x2="24" y2="4" stroke="currentColor" strokeWidth="1.5" strokeDasharray="5 3" />
          </svg>
          Blocks
        </span>
        <span className="flex items-center gap-1.5" aria-hidden="true">
          <svg className="text-muted-foreground opacity-50" width="24" height="8" viewBox="0 0 24 8">
            <line x1="0" y1="4" x2="24" y2="4" stroke="currentColor" strokeWidth="1.5" strokeDasharray="5 3" />
          </svg>
          Resolved blocker
        </span>
        <label className="flex cursor-pointer items-center gap-1.5">
          <input
            type="checkbox"
            checked={includeUnrelated}
            onChange={(event) => setIncludeUnrelated(event.target.checked)}
          />
          Show tasks without links
          {!includeUnrelated && graph.hiddenUnrelatedCount > 0 ? ` (${graph.hiddenUnrelatedCount} hidden)` : null}
        </label>
        <label className="flex cursor-pointer items-center gap-1.5">
          <input
            type="checkbox"
            checked={includeExternalBlockers}
            onChange={(event) => setIncludeExternalBlockers(event.target.checked)}
          />
          Show blockers outside this view
        </label>
      </div>

      <div
        ref={containerRef}
        className="relative overflow-hidden rounded-md border border-border bg-muted/20 touch-none select-none cursor-grab active:cursor-grabbing"
        style={{ height: VIEWPORT_HEIGHT }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onClickCapture={(event) => {
          if (!suppressClickRef.current) return;
          suppressClickRef.current = false;
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        {graph.nodes.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-sm text-muted-foreground">
            <p>No parent/subtask or blocking links between the tasks in this view.</p>
            {!includeUnrelated && graph.hiddenUnrelatedCount > 0 ? (
              <Button type="button" variant="outline" size="sm" onClick={() => setIncludeUnrelated(true)}>
                Show all {graph.hiddenUnrelatedCount} tasks
              </Button>
            ) : null}
          </div>
        ) : (
          <div
            className="absolute left-0 top-0 origin-top-left"
            style={{
              width: layout.width,
              height: layout.height,
              transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.scale})`,
            }}
          >
            <svg
              className="pointer-events-none absolute left-0 top-0 overflow-visible"
              width={layout.width}
              height={layout.height}
              aria-hidden="true"
            >
              <defs>
                {(["parent", "blocking", "resolved"] as const).map((tone) => (
                  <marker
                    key={tone}
                    id={`issue-graph-arrow-${tone}`}
                    className={tone === "blocking" ? "text-destructive" : "text-muted-foreground"}
                    viewBox="0 0 10 10"
                    refX="9"
                    refY="5"
                    markerWidth="7"
                    markerHeight="7"
                    orient="auto-start-reverse"
                  >
                    <path d="M 0 0 L 10 5 L 0 10 z" fill="currentColor" />
                  </marker>
                ))}
              </defs>
              {layout.edges.map((edge) => {
                const tone = edgeTone(edge);
                const dimmed = hoveredId !== null && edge.from !== hoveredId && edge.to !== hoveredId;
                return (
                  <path
                    key={edge.id}
                    d={issueGraphEdgePath(edge.points)}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={tone === "blocking" ? 2 : 1.5}
                    strokeDasharray={tone === "parent" ? undefined : "6 4"}
                    markerEnd={`url(#issue-graph-arrow-${tone})`}
                    className={cn(
                      "transition-opacity",
                      tone === "blocking" ? "text-destructive" : "text-muted-foreground",
                      tone === "resolved" && "opacity-50",
                      dimmed && "opacity-10",
                    )}
                    data-edge-kind={edge.kind}
                  />
                );
              })}
            </svg>
            {layout.nodes.map((node) => (
              <IssueGraphNodeCard
                key={node.id}
                node={node}
                width={nodeWidth}
                height={nodeHeight}
                dimmed={highlighted !== null && !highlighted.has(node.id)}
                isLive={liveIssueIds?.has(node.id) ?? false}
                assigneeName={node.issue?.assigneeAgentId ? agentNameById.get(node.issue.assigneeAgentId) ?? null : null}
                onHover={setHoveredId}
              />
            ))}
          </div>
        )}

        <div className="absolute right-2 top-2 flex flex-col overflow-hidden rounded-md border border-border bg-background shadow-sm">
          <button
            type="button"
            className="flex h-8 w-8 items-center justify-center text-muted-foreground hover:bg-accent hover:text-foreground"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={() => zoomAt(ZOOM_STEP)}
            title="Zoom in"
            aria-label="Zoom in"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            className="flex h-8 w-8 items-center justify-center border-t border-border text-muted-foreground hover:bg-accent hover:text-foreground"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={() => zoomAt(1 / ZOOM_STEP)}
            title="Zoom out"
            aria-label="Zoom out"
          >
            <Minus className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            className="flex h-8 w-8 items-center justify-center border-t border-border text-muted-foreground hover:bg-accent hover:text-foreground"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={fitToView}
            title="Fit to view"
            aria-label="Fit to view"
          >
            <Maximize2 className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
      <p className="text-xs text-muted-foreground">
        Drag or scroll to pan. Hold Ctrl or ⌘ while scrolling (or pinch) to zoom. Hover a task to highlight its links.
      </p>
    </div>
  );
}

function IssueGraphNodeCard<T extends IssueGraphViewIssue>({
  node,
  width,
  height,
  dimmed,
  isLive,
  assigneeName,
  onHover,
}: {
  node: IssueGraphLaidOutNode<T>;
  width: number;
  height: number;
  dimmed: boolean;
  isLive: boolean;
  assigneeName: string | null;
  onHover: (id: string | null) => void;
}) {
  const issue = node.issue;
  const external = node.external;
  const status = issue?.status ?? external?.status ?? null;
  const identifier = issue?.identifier ?? external?.identifier ?? null;
  const title = issue?.title ?? external?.title ?? null;
  const locked = external?.locked ?? false;
  const terminal = status !== null && TERMINAL_STATUSES.has(status);

  const className = cn(
    "absolute flex flex-col justify-center gap-1 overflow-hidden rounded-md border px-2.5 py-1.5 text-left no-underline text-inherit shadow-sm transition-opacity",
    external ? "border-dashed border-border bg-muted text-muted-foreground" : "border-border bg-card hover:ring-1 hover:ring-primary/30",
    status === "blocked" && !external && "border-destructive/50",
    terminal && "opacity-60",
    dimmed && "opacity-20",
  );
  const style = { left: node.x, top: node.y, width, height };
  const content = (
    <>
      <div className="flex min-w-0 items-center gap-1.5">
        {status ? <StatusIcon status={status} size="sm" /> : <Lock className="h-3 w-3 shrink-0" />}
        <span className="shrink-0 font-mono text-xs text-muted-foreground">
          {identifier ?? node.id.slice(0, 8)}
        </span>
        {isLive ? (
          <span className="relative flex h-2 w-2 shrink-0" title="Running now">
            <span className="absolute inline-flex h-full w-full animate-pulse rounded-full bg-blue-400 opacity-75" />
            <span className="relative inline-flex h-2 w-2 rounded-full bg-blue-500" />
          </span>
        ) : null}
        {external ? <span className="ml-auto shrink-0 text-xs">{locked ? "Hidden" : "Outside view"}</span> : null}
        {!external && assigneeName ? (
          <span className="ml-auto min-w-0 truncate text-xs text-muted-foreground">{assigneeName}</span>
        ) : null}
      </div>
      <p className="line-clamp-2 text-xs leading-snug">
        {locked ? "You do not have access to this task" : title ?? "Untitled task"}
      </p>
    </>
  );

  const hoverProps = {
    onMouseEnter: () => onHover(node.id),
    onMouseLeave: () => onHover(null),
  };
  const label = `${identifier ?? "Task"}${title ? `: ${title}` : ""}`;

  if (locked) {
    return (
      <div className={className} style={style} title="You do not have access to this task" {...hoverProps}>
        {content}
      </div>
    );
  }
  return (
    <Link
      to={`/issues/${identifier ?? node.id}`}
      disableIssueQuicklook
      draggable={false}
      className={className}
      style={style}
      title={label}
      data-issue-id={node.id}
      {...hoverProps}
    >
      {content}
    </Link>
  );
}
