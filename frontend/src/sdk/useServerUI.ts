import { useCallback, useEffect, useRef, useState } from "react";
import {
  ClientEventMessage,
  ServerMessage,
  SingleServerMessage,
  TreeState,
  parseServerMessage,
} from "./protocol";

export type ConnectionStatus = "connecting" | "connected" | "reconnecting";

export interface UIState {
  nodes: TreeState;
  rootId: string | null;
}

const DEFAULT_WS_URL = import.meta.env.VITE_WS_URL || "ws://localhost:3000";
const INITIAL_RECONNECT_MS = 500;
const MAX_RECONNECT_MS = 10_000;

function createEmptyUIState(): UIState {
  return { nodes: new Map(), rootId: null };
}

function applySingleMessage(
  nodes: TreeState,
  rootId: string | null,
  msg: SingleServerMessage
): string | null {
  switch (msg.type) {
    case "create": {
      const hasValue = Object.prototype.hasOwnProperty.call(msg.props, "value");
      nodes.set(msg.id, {
        id: msg.id,
        kind: msg.kind,
        props: msg.props,
        events: msg.events,
        children: msg.children,
        valueVersion: hasValue ? 1 : 0,
      });
      return rootId;
    }
    case "update": {
      const existing = nodes.get(msg.id);
      if (existing) {
        const hasValue = Object.prototype.hasOwnProperty.call(msg.props, "value");
        nodes.set(msg.id, {
          ...existing,
          props: { ...existing.props, ...msg.props },
          events: msg.events ?? existing.events,
          valueVersion: hasValue ? existing.valueVersion + 1 : existing.valueVersion,
        });
      }
      return rootId;
    }
    case "children": {
      const existing = nodes.get(msg.id);
      if (existing) {
        nodes.set(msg.id, { ...existing, children: msg.children });
      }
      return rootId;
    }
    case "destroy": {
      nodes.delete(msg.id);
      return rootId === msg.id ? null : rootId;
    }
    case "root": {
      return msg.id;
    }
  }
}

// Pure reducer for applying a server message (single or batch) atomically to UIState.
export function applyServerMessage(prev: UIState, msg: ServerMessage): UIState {
  const nextNodes = new Map(prev.nodes);
  let nextRootId = prev.rootId;

  if (msg.type === "batch") {
    for (const inner of msg.messages) {
      nextRootId = applySingleMessage(nextNodes, nextRootId, inner);
    }
  } else {
    nextRootId = applySingleMessage(nextNodes, nextRootId, msg);
  }

  return { nodes: nextNodes, rootId: nextRootId };
}

export function useServerUI(url: string = DEFAULT_WS_URL) {
  const [uiState, setUIState] = useState<UIState>(createEmptyUIState);
  const [status, setStatus] = useState<ConnectionStatus>("connecting");
  const wsRef = useRef<WebSocket | null>(null);

  // ISSUE (original): `wsRef.current?.send(...)` did not check `readyState`, so
  // clicking while connecting or disconnected threw an uncaught InvalidStateError.
  // FIX: Guard sends with `readyState === WebSocket.OPEN`.
  const sendEvent = useCallback(
    (id: string, event: string, payload?: unknown) => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        console.warn(`Dropped "${event}" event for ${id}: WebSocket is not open`);
        return;
      }
      const message: ClientEventMessage = {
        type: "event",
        id,
        event,
        payload: payload ?? null,
      };
      ws.send(JSON.stringify(message));
    },
    []
  );

  useEffect(() => {
    // ISSUE (original): Hardcoded localhost URL, no reconnection on disconnect,
    // no connection status feedback, and stale nodes persisted across disconnects.
    // FIX: Manage connection lifecycle with exponential backoff reconnection,
    // clean state reset on new session open, and unmount disposal guards.
    let disposed = false;
    let attempt = 0;
    let reconnectTimer: number | null = null;

    const connect = () => {
      if (disposed) return;

      const ws = new WebSocket(url);
      wsRef.current = ws;

      ws.onopen = () => {
        if (disposed || wsRef.current !== ws) return;
        attempt = 0;
        setStatus("connected");
        // Reset any stale tree from a previous disconnected session before
        // the server pushes the new session's initial batch.
        setUIState(createEmptyUIState());
      };

      ws.onmessage = (e) => {
        if (disposed || wsRef.current !== ws) return;
        const msg = parseServerMessage(e.data);
        if (!msg) return;
        setUIState((prev) => applyServerMessage(prev, msg));
      };

      ws.onerror = () => {
        // Browsers always fire `onclose` after a connection error, which triggers
        // the reconnect backoff below; log here for visibility without throwing.
        if (!disposed) {
          console.warn(`WebSocket connection error (${url})`);
        }
      };

      ws.onclose = () => {
        if (disposed || wsRef.current !== ws) return;
        wsRef.current = null;
        setStatus("reconnecting");

        const delay = Math.min(
          INITIAL_RECONNECT_MS * 2 ** attempt,
          MAX_RECONNECT_MS
        );
        attempt += 1;
        reconnectTimer = window.setTimeout(connect, delay);
      };
    };

    setStatus("connecting");
    connect();

    return () => {
      disposed = true;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
      }
      const ws = wsRef.current;
      wsRef.current = null;
      if (ws) {
        ws.close();
      }
    };
  }, [url]);

  return {
    nodes: uiState.nodes,
    rootId: uiState.rootId,
    status,
    sendEvent,
  };
}
