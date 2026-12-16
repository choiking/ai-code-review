import React, { useCallback, useEffect, useRef, useState } from "react";

type NodeData = {
  id: string;
  kind: "Button" | "Text" | "Container" | "Input";
  props: Record<string, unknown>;
  events: string[];
  children: string[];
};

type TreeState = Map<string, NodeData>;

function useServerUI() {
  const [nodes, setNodes] = useState<TreeState>(new Map());
  // ISSUE (original): The client had no rootId and instead scanned every node on
  // every render to find unreferenced nodes, causing detached nodes to leak onto
  // the screen as rogue top-level roots.
  // FIX: Track the explicit rootId pushed by the server via `{ type: "root", id }`.
  const [rootId, setRootId] = useState<string | null>(null);
  const wsRef = useRef<WebSocket | null>(null);

  const sendEvent = useCallback(
    (id: string, event: string, payload?: unknown) => {
      wsRef.current?.send(
        JSON.stringify({ type: "event", id, event, payload: payload ?? null })
      );
    },
    []
  );

  useEffect(() => {
    const ws = new WebSocket("ws://localhost:3000");
    wsRef.current = ws;

    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      let nextRootId: string | null | undefined = undefined;
      setNodes((prev) => {
        const next = new Map(prev);
        const apply = (m: typeof msg) => {
          if (m.type === "create") {
            next.set(m.id, { id: m.id, kind: m.kind, props: m.props, events: m.events, children: m.children });
          } else if (m.type === "update") {
            const existing = next.get(m.id);
            if (existing) {
              next.set(m.id, {
                ...existing,
                props: { ...existing.props, ...m.props },
                events: Array.isArray(m.events) ? m.events : existing.events,
              });
            }
          } else if (m.type === "children") {
            const existing = next.get(m.id);
            if (existing) next.set(m.id, { ...existing, children: m.children });
          } else if (m.type === "destroy") {
            next.delete(m.id);
          } else if (m.type === "root") {
            nextRootId = m.id ?? null;
          }
        };
        if (msg.type === "batch") {
          for (const m of msg.messages) apply(m);
        } else {
          apply(msg);
        }
        return next;
      });
      if (nextRootId !== undefined) {
        setRootId(nextRootId);
      }
    };

    return () => ws.close();
  }, []);

  return { nodes, rootId, sendEvent };
}

// Input needs local state so typing is instant, but syncs when server pushes a value update.
function InputNode({
  node,
  sendEvent,
}: {
  node: NodeData;
  sendEvent: (id: string, event: string, payload?: unknown) => void;
}) {
  const [localValue, setLocalValue] = useState((node.props.value as string) ?? "");

  useEffect(() => {
    setLocalValue((node.props.value as string) ?? "");
  }, [node.props.value]);

  return (
    <input
      style={node.props.style as React.CSSProperties}
      placeholder={node.props.placeholder as string}
      value={localValue}
      onChange={(e) => {
        setLocalValue(e.target.value);
        if (node.events.includes("change")) {
          sendEvent(node.id, "change", e.target.value);
        }
      }}
    />
  );
}

function ServerNode({
  id,
  nodes,
  sendEvent,
}: {
  id: string;
  nodes: TreeState;
  sendEvent: (id: string, event: string, payload?: unknown) => void;
}) {
  const node = nodes.get(id);
  if (!node) return null;

  const { kind, props, events, children } = node;

  const childElements = children.map((childId) => (
    <ServerNode key={childId} id={childId} nodes={nodes} sendEvent={sendEvent} />
  ));

  if (kind === "Input") {
    return <InputNode node={node} sendEvent={sendEvent} />;
  }

  if (kind === "Button") {
    return (
      <button
        style={props.style as React.CSSProperties}
        onClick={
          events.includes("click") ? () => sendEvent(id, "click") : undefined
        }
      >
        {props.text as string}
        {childElements}
      </button>
    );
  }

  if (kind === "Text") {
    return (
      <span style={props.style as React.CSSProperties}>
        {props.text as string}
        {childElements}
      </span>
    );
  }

  if (kind === "Container") {
    return <div style={props.style as React.CSSProperties}>{childElements}</div>;
  }

  return null;
}

export default function App() {
  const { nodes, rootId, sendEvent } = useServerUI();

  if (!rootId || !nodes.has(rootId)) return <p>Waiting for server...</p>;

  return <ServerNode id={rootId} nodes={nodes} sendEvent={sendEvent} />;
}
