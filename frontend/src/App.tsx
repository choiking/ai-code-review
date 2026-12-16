import { ServerNode } from "./sdk/ServerNode";
import { useServerUI } from "./sdk/useServerUI";

// ISSUE (original): App.tsx combined WebSocket transport, protocol parsing, state
// management, and component rendering in a single file with no connection status UI.
// FIX: Delegate transport/protocol/rendering to modular SDK modules and render
// explicit connection feedback when connecting or reconnecting.
export default function App() {
  const { nodes, rootId, status, sendEvent } = useServerUI();

  if (status === "connecting" || !rootId || !nodes.has(rootId)) {
    return (
      <p style={{ fontFamily: "sans-serif", textAlign: "center", marginTop: "40px" }}>
        {status === "reconnecting"
          ? "Disconnected from server. Reconnecting..."
          : "Connecting to server..."}
      </p>
    );
  }

  return (
    <>
      {status === "reconnecting" && (
        <div
          role="status"
          style={{
            fontFamily: "sans-serif",
            fontSize: "13px",
            textAlign: "center",
            padding: "8px 12px",
            background: "#fef3c7",
            color: "#92400e",
            borderBottom: "1px solid #fde68a",
          }}
        >
          Connection lost. Reconnecting to server...
        </div>
      )}
      <ServerNode id={rootId} nodes={nodes} sendEvent={sendEvent} />
    </>
  );
}
