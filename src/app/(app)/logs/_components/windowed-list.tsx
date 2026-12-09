"use client";

import {
  Children,
  isValidElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
} from "react";
import { Table } from "@heroui/react";
import {
  DEFAULT_OVERSCAN_PX,
  FOLLOW_SLACK_PX,
  heightBucket,
  intersectsWindow,
  isNearBottom,
  type HeightBucketClass,
} from "./window-range";

const FOCUSABLE =
  "a[href],button:not([disabled]),input:not([disabled]),textarea:not([disabled]),select:not([disabled]),[tabindex]:not([tabindex='-1'])";
const SCROLL_ROOT_SLACK_PX = 32;
const PLACEHOLDER_CELL_KEY = "windowed-placeholder";

type Snapshot = {
  visible: ReadonlySet<string> | null;
  buckets: ReadonlyMap<string, HeightBucketClass>;
};

type ListApi = {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => Snapshot;
  setOverscan: (overscan: number) => void;
  setNode: (key: string, node: Element | null) => void;
  trackHeight: (key: string, node: Element | null) => void;
  pruneKeys: (active: ReadonlySet<string>) => void;
  recompute: () => void;
  notePosition: (anchor: Element | null) => void;
  attach: (observer: IntersectionObserver | null) => void;
  takeRestore: () => { key: string; onNode: boolean } | null;
  restoreFocus: (pending: { key: string; onNode: boolean }) => void;
  nearBottom: () => boolean;
  node: (key: string) => Element | null;
  anchor: () => Element | null;
};

const INITIAL_SNAPSHOT: Snapshot = { visible: null, buckets: new Map() };

function serverSnapshot(): Snapshot {
  return INITIAL_SNAPSHOT;
}

function sameSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) return false;
  for (const key of left) if (!right.has(key)) return false;
  return true;
}

function sameSnapshot(left: Snapshot, right: Snapshot): boolean {
  if (left.visible === null || right.visible === null) return left.visible === right.visible && left.buckets.size === 0 && right.buckets.size === 0;
  if (!sameSet(left.visible, right.visible) || left.buckets.size !== right.buckets.size) return false;
  for (const [key, bucket] of left.buckets) if (right.buckets.get(key) !== bucket) return false;
  return true;
}

function verticalScrollRoot(start: Element): Element | null {
  let node = start.parentElement;
  while (node && node !== document.documentElement) {
    const { overflowY } = getComputedStyle(node);
    const scrolls = overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay";
    if (scrolls && node.scrollHeight > node.clientHeight + SCROLL_ROOT_SLACK_PX) return node;
    node = node.parentElement;
  }
  return null;
}

function isWithinOverscan(node: Element, overscan: number): boolean {
  if (!node.isConnected || typeof node.getBoundingClientRect !== "function") return false;
  const rect = node.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return false;
  let viewTop = 0;
  let viewBottom = window.innerHeight;
  const root = verticalScrollRoot(node);
  if (root) {
    const box = root.getBoundingClientRect();
    viewTop = Math.max(viewTop, box.top);
    viewBottom = Math.min(viewBottom, box.bottom);
  }
  return intersectsWindow(rect.top, rect.bottom, viewTop, viewBottom, overscan);
}

function readNearBottom(anchor: Element | null): boolean {
  if (!anchor) return false;
  const root = verticalScrollRoot(anchor);
  if (root) return isNearBottom(root.scrollTop, root.clientHeight, root.scrollHeight, FOLLOW_SLACK_PX);
  const scrolling = document.scrollingElement;
  if (!scrolling) return false;
  return isNearBottom(scrolling.scrollTop, window.innerHeight, scrolling.scrollHeight, FOLLOW_SLACK_PX);
}

function createListApi(): ListApi {
  let snapshot = INITIAL_SNAPSHOT;
  let observer: IntersectionObserver | null = null;
  let overscan = DEFAULT_OVERSCAN_PX;
  let atBottom = false;
  let restore: { key: string; onNode: boolean } | null = null;
  const listeners = new Set<() => void>();
  const nodes = new Map<string, Element>();
  const heights = new Map<string, HeightBucketClass>();
  const pinned = new Set<string>();
  const unbinds = new Map<string, () => void>();
  const heightObservers = new Map<string, ResizeObserver>();

  function publish(visible: ReadonlySet<string> | null) {
    const next = { visible, buckets: new Map(heights) };
    if (sameSnapshot(snapshot, next)) return;
    snapshot = next;
    for (const listener of listeners) listener();
  }

  function recompute() {
    const visible = new Set<string>();
    for (const [key, node] of nodes) {
      if (pinned.has(key) || isWithinOverscan(node, overscan)) visible.add(key);
    }
    publish(visible);
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot() {
      return snapshot;
    },
    setOverscan(value) {
      overscan = value;
    },
    setNode(key, node) {
      const previous = nodes.get(key) ?? null;
      if (previous === node) return;
      unbinds.get(key)?.();
      unbinds.delete(key);
      if (previous) observer?.unobserve(previous);
      if (!node) {
        nodes.delete(key);
        return;
      }
      nodes.set(key, node);
      const onFocusIn = () => {
        pinned.add(key);
        const showing = snapshot.visible === null || snapshot.visible.has(key);
        if (!showing) {
          restore = { key, onNode: document.activeElement === node };
          const visible = new Set(snapshot.visible);
          visible.add(key);
          publish(visible);
        }
      };
      const onFocusOut: EventListener = (event) => {
        if (!(event instanceof FocusEvent)) return;
        const next = event.relatedTarget;
        if (next instanceof Node && node.contains(next)) return;
        if (restore?.key === key) return;
        if (!pinned.delete(key)) return;
        recompute();
      };
      node.addEventListener("focusin", onFocusIn);
      node.addEventListener("focusout", onFocusOut);
      unbinds.set(key, () => {
        node.removeEventListener("focusin", onFocusIn);
        node.removeEventListener("focusout", onFocusOut);
      });
      observer?.observe(node);
    },
    trackHeight(key, node) {
      heightObservers.get(key)?.disconnect();
      heightObservers.delete(key);
      if (!node || typeof node.getBoundingClientRect !== "function") return;
      const measure = () => {
        const height = node.getBoundingClientRect().height;
        if (height > 0) heights.set(key, heightBucket(height));
      };
      const resize = new ResizeObserver(measure);
      resize.observe(node);
      heightObservers.set(key, resize);
      measure();
    },
    pruneKeys(active) {
      for (const key of heights.keys()) if (!active.has(key)) heights.delete(key);
      for (const key of pinned) if (!active.has(key)) pinned.delete(key);
    },
    recompute,
    notePosition(anchor) {
      atBottom = readNearBottom(anchor);
    },
    attach(next) {
      observer = next;
      if (!next) return;
      for (const node of nodes.values()) next.observe(node);
    },
    takeRestore() {
      const pending = restore;
      restore = null;
      return pending;
    },
    restoreFocus(pending) {
      restore = pending;
    },
    nearBottom() {
      return atBottom;
    },
    node(key) {
      return nodes.get(key) ?? null;
    },
    anchor() {
      for (const node of nodes.values()) {
        if (node.isConnected) return node;
      }
      return null;
    },
  };
}

function isTableRowElement(node: ReactNode): node is ReactElement<{ children?: ReactNode }> {
  return isValidElement(node) && node.type === Table.Row;
}

function columnCount(row: ReactElement<{ children?: ReactNode }>): number {
  let count = 0;
  for (const child of Children.toArray(row.props.children)) {
    if (!isValidElement(child)) continue;
    const span = (child.props as { colSpan?: number }).colSpan;
    count += typeof span === "number" && span > 0 ? span : 1;
  }
  return Math.max(count, 1);
}

function useAttach(api: ListApi, slotKey: string, mounted: boolean) {
  const attach = useCallback(
    (node: HTMLElement | null) => {
      api.setNode(slotKey, node);
    },
    [api, slotKey],
  );
  useEffect(() => {
    if (!mounted) return;
    const node = api.node(slotKey);
    if (node) api.trackHeight(slotKey, node);
    return () => api.trackHeight(slotKey, null);
  }, [mounted, api, slotKey]);
  return attach;
}

function FlowSlot({
  slotKey,
  mounted,
  bucket,
  api,
  children,
}: {
  slotKey: string;
  mounted: boolean;
  bucket: HeightBucketClass;
  api: ListApi;
  children: ReactNode;
}) {
  const attach = useAttach(api, slotKey, mounted);
  return (
    <div
      ref={attach}
      className={mounted ? undefined : bucket}
      tabIndex={mounted ? undefined : 0}
      data-windowed={mounted ? "item" : "placeholder"}
    >
      {mounted ? children : null}
    </div>
  );
}

function TableSlot({
  slotKey,
  mounted,
  bucket,
  columns,
  api,
  children,
}: {
  slotKey: string;
  mounted: boolean;
  bucket: HeightBucketClass;
  columns: number;
  api: ListApi;
  children: ReactNode;
}) {
  const attach = useAttach(api, slotKey, mounted);
  const cells = isTableRowElement(children) ? children.props.children : children;
  return (
    <Table.Row id={slotKey} ref={attach}>
      {mounted ? (
        cells
      ) : (
        <Table.Cell key={PLACEHOLDER_CELL_KEY} colSpan={columns}>
          <div className={bucket} tabIndex={0} data-windowed="placeholder" />
        </Table.Cell>
      )}
    </Table.Row>
  );
}

export function WindowedList<T>({
  items,
  itemKey,
  estimatePx,
  overscanPx,
  tableColumns,
  render,
  follow,
  className,
}: {
  items: readonly T[];
  itemKey: (item: T, index: number) => string;
  estimatePx: number;
  overscanPx?: number;
  tableColumns?: number;
  render: (item: T) => ReactNode;
  follow?: boolean;
  className?: string;
}) {
  const [api] = useState(createListApi);
  const snapshot = useSyncExternalStore(api.subscribe, api.getSnapshot, serverSnapshot);
  const overscan = Math.max(0, overscanPx ?? DEFAULT_OVERSCAN_PX);
  const estimateClass = heightBucket(estimatePx);
  const sample = tableColumns === undefined && items.length > 0 ? render(items[0]) : null;
  const tableMode = tableColumns !== undefined ? true : isTableRowElement(sample);
  const columns = tableColumns ?? (isTableRowElement(sample) ? columnCount(sample) : 1);
  const keys = items.map((item, index) => itemKey(item, index));
  const keySignature = JSON.stringify(keys);
  const lastKey = keys.length === 0 ? "" : keys[keys.length - 1]!;
  const tail = `${items.length}:${lastKey}`;
  const tailRef = useRef<string | null>(null);

  useEffect(() => {
    api.setOverscan(overscan);
    api.notePosition(api.anchor());
    let frame = 0;
    const recompute = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        api.recompute();
      });
    };
    const onScroll = () => {
      api.notePosition(api.anchor());
      recompute();
    };
    const observer = new IntersectionObserver(() => recompute(), {
      root: null,
      rootMargin: `${overscan}px 0px`,
      threshold: 0,
    });
    api.attach(observer);
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    window.addEventListener("resize", recompute);
    recompute();
    return () => {
      if (frame) cancelAnimationFrame(frame);
      observer.disconnect();
      api.attach(null);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", recompute);
    };
  }, [api, overscan]);

  useEffect(() => {
    const activeKeys = new Set(JSON.parse(keySignature) as string[]);
    api.pruneKeys(activeKeys);
    const frame = requestAnimationFrame(() => api.recompute());
    return () => cancelAnimationFrame(frame);
  }, [api, keySignature]);

  useLayoutEffect(() => {
    const pending = api.takeRestore();
    if (!pending) return;
    const node = api.node(pending.key);
    if (!(node instanceof HTMLElement) || !node.isConnected) {
      api.restoreFocus(pending);
      return;
    }
    if (node.contains(document.activeElement)) return;
    if (node instanceof HTMLTableRowElement && pending.onNode) {
      node.focus({ preventScroll: true });
      return;
    }
    const target = node.querySelector<HTMLElement>(FOCUSABLE);
    (target ?? node).focus({ preventScroll: true });
  }, [snapshot, api]);

  useLayoutEffect(() => {
    const previous = tailRef.current;
    tailRef.current = tail;
    if (!follow || previous === null || previous === tail) return;
    if (!api.nearBottom()) return;
    const node = api.node(lastKey);
    if (node instanceof HTMLElement) node.scrollIntoView({ block: "end", inline: "nearest" });
  }, [follow, tail, lastKey, api]);

  const rows = items.map((item, index) => {
    const key = keys[index]!;
    const mounted = snapshot.visible === null || snapshot.visible.has(key);
    const bucket = snapshot.buckets.get(key) ?? estimateClass;
    const content = mounted ? (index === 0 && sample !== null ? sample : render(item)) : null;
    if (tableMode) {
      return (
        <TableSlot key={key} slotKey={key} mounted={mounted} bucket={bucket} columns={columns} api={api}>
          {content}
        </TableSlot>
      );
    }
    return (
      <FlowSlot key={key} slotKey={key} mounted={mounted} bucket={bucket} api={api}>
        {content}
      </FlowSlot>
    );
  });

  if (tableMode) return rows;
  return <div className={className}>{rows}</div>;
}
