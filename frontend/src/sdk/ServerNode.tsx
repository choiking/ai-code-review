import React, { useEffect, useState } from "react";
import { NodeData, TreeState } from "./protocol";

export type SendEventFn = (id: string, event: string, payload?: unknown) => void;

function asStyle(value: unknown): React.CSSProperties | undefined {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as React.CSSProperties;
  }
  return undefined;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

// Input keeps local state so typing feels instant, and syncs whenever the server
// explicitly pushes a `value` update (tracked by `node.valueVersion`).
const InputNode = React.memo(function InputNode({
  node,
  sendEvent,
}: {
  node: NodeData;
  sendEvent: SendEventFn;
}) {
  const serverValue = asString(node.props.value);
  const [localValue, setLocalValue] = useState(serverValue);

  // Sync on `node.valueVersion` as well as `serverValue` so consecutive server
  // resets to the same string (e.g. clearing input to "" on every Todo Add)
  // always clear the controlled input.
  useEffect(() => {
    setLocalValue(serverValue);
  }, [serverValue, node.valueVersion]);

  return (
    <input
      style={asStyle(node.props.style)}
      placeholder={asString(node.props.placeholder)}
      value={localValue}
      onChange={(e) => {
        const nextValue = e.target.value;
        setLocalValue(nextValue);
        if (node.events.includes("change")) {
          sendEvent(node.id, "change", nextValue);
        }
      }}
    />
  );
});

export function ServerNode({
  id,
  nodes,
  sendEvent,
}: {
  id: string;
  nodes: TreeState;
  sendEvent: SendEventFn;
}) {
  const node = nodes.get(id);
  if (!node) return null;

  const { kind, props, events, children } = node;

  const childElements = children.map((childId) => (
    <ServerNode key={childId} id={childId} nodes={nodes} sendEvent={sendEvent} />
  ));

  switch (kind) {
    case "Input":
      return <InputNode node={node} sendEvent={sendEvent} />;
    case "Button":
      return (
        <button
          style={asStyle(props.style)}
          onClick={
            events.includes("click") ? () => sendEvent(id, "click") : undefined
          }
        >
          {asString(props.text)}
          {childElements}
        </button>
      );
    case "Text":
      return (
        <span style={asStyle(props.style)}>
          {asString(props.text)}
          {childElements}
        </span>
      );
    case "Container":
      return <div style={asStyle(props.style)}>{childElements}</div>;
    default: {
      console.warn(`Unknown server component kind: "${String(kind)}"`);
      return null;
    }
  }
}
