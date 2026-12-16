export type ComponentKind = "Button" | "Text" | "Container" | "Input";

export interface NodeData {
  id: string;
  kind: ComponentKind;
  props: Record<string, unknown>;
  events: string[];
  children: string[];
  // ISSUE (original): InputNode only synced localValue via `useEffect(..., [node.props.value])`.
  // After the 1st Todo cleared `value` from `undefined` to `""`, every subsequent clear
  // sent `value: ""` again—React saw `"" === ""` and skipped the effect, leaving stale
  // text stuck in the input box on the 2nd+ Todo.
  // FIX: Increment `valueVersion` whenever the server explicitly sends `props.value`
  // so InputNode reliably syncs even for repeated identical values.
  valueVersion: number;
}

export type TreeState = Map<string, NodeData>;

export interface CreateMessage {
  type: "create";
  id: string;
  kind: ComponentKind;
  props: Record<string, unknown>;
  events: string[];
  children: string[];
}

export interface UpdateMessage {
  type: "update";
  id: string;
  props: Record<string, unknown>;
  events?: string[];
}

export interface ChildrenMessage {
  type: "children";
  id: string;
  children: string[];
}

export interface DestroyMessage {
  type: "destroy";
  id: string;
}

export interface RootMessage {
  type: "root";
  id: string | null;
}

export type SingleServerMessage =
  | CreateMessage
  | UpdateMessage
  | ChildrenMessage
  | DestroyMessage
  | RootMessage;

export interface BatchMessage {
  type: "batch";
  messages: SingleServerMessage[];
}

export type ServerMessage = SingleServerMessage | BatchMessage;

export interface ClientEventMessage {
  type: "event";
  id: string;
  event: string;
  payload: unknown;
}

const VALID_KINDS = new Set<string>(["Button", "Text", "Container", "Input"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isSingleServerMessage(value: unknown): value is SingleServerMessage {
  if (!isRecord(value) || typeof value.type !== "string") return false;

  switch (value.type) {
    case "create":
      return (
        typeof value.id === "string" &&
        typeof value.kind === "string" &&
        VALID_KINDS.has(value.kind) &&
        isRecord(value.props) &&
        isStringArray(value.events) &&
        isStringArray(value.children)
      );
    case "update":
      return (
        typeof value.id === "string" &&
        isRecord(value.props) &&
        (value.events === undefined || isStringArray(value.events))
      );
    case "children":
      return typeof value.id === "string" && isStringArray(value.children);
    case "destroy":
      return typeof value.id === "string";
    case "root":
      return value.id === null || typeof value.id === "string";
    default:
      return false;
  }
}

// ISSUE (original): `JSON.parse(e.data)` ran with no try/catch and no runtime
// schema checks, so a single malformed message crashed `ws.onmessage`.
// FIX: Parse defensively and validate the wire message against known protocol shapes.
export function parseServerMessage(raw: unknown): ServerMessage | null {
  if (typeof raw !== "string") return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    console.error("Failed to parse server WebSocket message:", err);
    return null;
  }

  if (isRecord(parsed) && parsed.type === "batch") {
    if (!Array.isArray(parsed.messages)) return null;
    const validMessages = parsed.messages.filter(isSingleServerMessage);
    return { type: "batch", messages: validMessages };
  }

  return isSingleServerMessage(parsed) ? parsed : null;
}
