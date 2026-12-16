const { randomUUID } = require("crypto");

// Standard WebSocket OPEN readyState value (RFC 6455 / ws library).
const WS_OPEN = 1;

class Component {
  constructor(sdk) {
    this.id = randomUUID();
    this.sdk = sdk;
    this._props = {};
    // ISSUE (original): _eventHandlers was a plain object `{}`, so a malicious or
    // buggy client sending `event: "toString"` or `"constructor"` would resolve
    // Object.prototype methods in `_dispatch` and invoke them.
    // FIX: Use a Map so only explicitly registered event names can be dispatched.
    this._eventHandlers = new Map();
    this._children = [];
    this._created = false;
    // ISSUE (original): Prop updates required manually calling `.update()...flush()`,
    // which had three bugs: (1) calling setters without `.update()` silently drifted
    // server/client state, (2) forgetting `.flush()` stuck the component in update mode,
    // and (3) `.flush()` sent an unbatched frame immediately (potentially before `create`).
    // FIX: Track dirty props/children/events and coalesce all mutations into the
    // SDK's automatic microtask batch.
    this._dirtyProps = null;
    this._childrenDirty = false;
    this._eventsDirty = false;
    sdk._register(this);
  }

  // Sets a prop. Before initial creation, populates _props for the upcoming create
  // message; after creation, automatically queues a batched diff update.
  _setProp(key, val) {
    this._props[key] = val;
    if (this._created) {
      if (this._dirtyProps === null) {
        this._dirtyProps = {};
      }
      this._dirtyProps[key] = val;
      this.sdk._scheduleUpdate(this);
    }
    return this;
  }

  style(styleObj) {
    return this._setProp("style", styleObj);
  }

  // ISSUE (original): Event handlers could only be registered before first flush.
  // FIX: Validate arguments and support dynamic event registration/removal after
  // creation by syncing the updated event list in the next batch.
  on(event, handler) {
    if (typeof event !== "string" || !event) {
      throw new TypeError("Event name must be a non-empty string");
    }
    if (typeof handler !== "function") {
      throw new TypeError("Event handler must be a function");
    }
    const isNewEvent = !this._eventHandlers.has(event);
    this._eventHandlers.set(event, handler);
    if (this._created && isNewEvent) {
      this._eventsDirty = true;
      this.sdk._scheduleUpdate(this);
    }
    return this;
  }

  off(event) {
    if (this._eventHandlers.delete(event) && this._created) {
      this._eventsDirty = true;
      this.sdk._scheduleUpdate(this);
    }
    return this;
  }

  // ISSUE (original): Calling children() multiple times in the same tick pushed
  // multiple deferred callbacks and sent redundant `children` messages, and there
  // was no validation against invalid children or parent-child cycles.
  // FIX: Validate child components, prevent cycles, and coalesce repeated calls
  // into a single `children` message per flush via `_childrenDirty`.
  children(...components) {
    for (const child of components) {
      if (!(child instanceof Component) || child.sdk !== this.sdk) {
        throw new TypeError("All children must be Component instances from the same SDK");
      }
      if (child === this || this._wouldCreateCycle(child)) {
        throw new Error(`Circular component hierarchy detected for component ${this.id}`);
      }
    }

    this._children = components;
    if (this._created) {
      this._childrenDirty = true;
      this.sdk._scheduleUpdate(this);
    }
    return this;
  }

  _wouldCreateCycle(candidateChild) {
    const stack = [...candidateChild._children];
    const seen = new Set();
    while (stack.length > 0) {
      const current = stack.pop();
      if (current === this) return true;
      if (!seen.has(current)) {
        seen.add(current);
        stack.push(...current._children);
      }
    }
    return false;
  }

  // Kept as backward-compatible no-ops since prop setters now auto-batch into
  // the SDK's microtask flush.
  update() {
    return this;
  }

  flush() {
    return this;
  }

  _sendCreate() {
    this._created = true;
    this.sdk._send({
      type: "create",
      id: this.id,
      kind: this.constructor.name,
      props: { ...this._props },
      events: Array.from(this._eventHandlers.keys()),
      children: this._children.map((c) => c.id),
    });
  }

  _flushUpdates() {
    if (this._dirtyProps !== null || this._eventsDirty) {
      const msg = {
        type: "update",
        id: this.id,
        props: this._dirtyProps ?? {},
      };
      if (this._eventsDirty) {
        msg.events = Array.from(this._eventHandlers.keys());
      }
      this._dirtyProps = null;
      this._eventsDirty = false;
      this.sdk._send(msg);
    }

    if (this._childrenDirty) {
      this._childrenDirty = false;
      this.sdk._send({
        type: "children",
        id: this.id,
        children: this._children.map((c) => c.id),
      });
    }
  }

  _dispatch(event, payload) {
    const handler = this._eventHandlers.get(event);
    if (handler) handler(payload);
  }

  destroy() {
    this.sdk._registry.delete(this.id);
    // Schedule the destroy into the batch so it is always sent atomically
    // alongside any creates/children updates triggered in the same event cycle.
    this.sdk._scheduleCallback(() => {
      this.sdk._send({ type: "destroy", id: this.id });
    });
  }
}

class Button extends Component {
  text(val) {
    return this._setProp("text", val);
  }
}

class Text extends Component {
  text(val) {
    return this._setProp("text", val);
  }
}

class Container extends Component {}

class Input extends Component {
  placeholder(val) {
    return this._setProp("placeholder", val);
  }

  value(val) {
    return this._setProp("value", val);
  }

  // ISSUE (original): Server-side Input._props.value stayed stale as the user typed
  // on the client, diverging server state from client state.
  // FIX: Keep _props.value synced when a string `change` event arrives from the client
  // (without re-emitting an echo update back to the client).
  _dispatch(event, payload) {
    if (event === "change") {
      if (typeof payload !== "string") return;
      this._props.value = payload;
    }
    super._dispatch(event, payload);
  }
}

class SDK {
  constructor(ws) {
    this.ws = ws;
    this._registry = new Map();
    this._pendingCreates = [];
    this._pendingUpdates = new Set();
    this._pendingCallbacks = [];
    this._flushScheduled = false;
    // ISSUE (original): `_batchBuffer` was never initialized in the constructor,
    // leaving it `undefined`. In `_send()`, `this._batchBuffer !== null` evaluated
    // to `true` before the first flush, crashing with TypeError on `.push()`.
    // FIX: Explicitly initialize `_batchBuffer` to `null`.
    this._batchBuffer = null;
    this._disposed = false;

    this._onMessage = (rawData) => this._handleMessage(rawData);
    ws.on("message", this._onMessage);
  }

  // ISSUE (original): JSON parsing and event handler execution shared a single
  // try/catch block that logged every application exception as
  // "Failed to parse client message", and message fields were not validated.
  // FIX: Validate message shape and isolate parse errors from handler errors.
  _handleMessage(rawData) {
    if (this._disposed) return;

    let msg;
    try {
      msg = JSON.parse(typeof rawData === "string" ? rawData : rawData.toString("utf8"));
    } catch (err) {
      console.error("Failed to parse client message:", err);
      return;
    }

    if (!msg || typeof msg !== "object" || msg.type !== "event") return;
    if (typeof msg.id !== "string" || typeof msg.event !== "string") return;

    const component = this._registry.get(msg.id);
    if (!component) return;

    try {
      component._dispatch(msg.event, msg.payload ?? null);
    } catch (err) {
      console.error(
        `Error in "${msg.event}" handler for component ${msg.id}:`,
        err
      );
    }
  }

  _register(component) {
    if (this._disposed) return;
    this._registry.set(component.id, component);
    this._pendingCreates.push(component);
    this._scheduleFlush();
  }

  _scheduleUpdate(component) {
    if (this._disposed) return;
    this._pendingUpdates.add(component);
    this._scheduleFlush();
  }

  // Schedules a callback to run after creates and updates in the current flush.
  _scheduleCallback(cb) {
    if (this._disposed) return;
    this._pendingCallbacks.push(cb);
    this._scheduleFlush();
  }

  _scheduleFlush() {
    if (!this._flushScheduled && !this._disposed) {
      this._flushScheduled = true;
      Promise.resolve().then(() => this._flush());
    }
  }

  _flush() {
    this._flushScheduled = false;
    if (this._disposed || this.ws.readyState !== WS_OPEN) {
      // Drop queued mutations if the connection is already closed/disposed.
      this._pendingCreates.length = 0;
      this._pendingUpdates.clear();
      this._pendingCallbacks.length = 0;
      return;
    }

    this._batchBuffer = [];
    let batch = [];

    try {
      // 1. Topological sort (post-order DFS) so children are created before parents.
      const pending = this._pendingCreates.splice(0);
      const pendingSet = new Set(pending);
      const visited = new Set();
      const sorted = [];

      const visit = (c) => {
        if (visited.has(c.id)) return;
        visited.add(c.id);
        for (const child of c._children) {
          if (pendingSet.has(child)) visit(child);
        }
        sorted.push(c);
      };

      for (const c of pending) visit(c);
      for (const c of sorted) c._sendCreate();

      // 2. Flush coalesced prop/event/children updates for already-created components.
      const updates = Array.from(this._pendingUpdates);
      this._pendingUpdates.clear();
      for (const c of updates) {
        if (c._created) c._flushUpdates();
      }

      // 3. Run deferred callbacks (e.g. destroys).
      const callbacks = this._pendingCallbacks.splice(0);
      for (const cb of callbacks) cb();

      batch = this._batchBuffer;
    } finally {
      // Always restore _batchBuffer to null even if an exception occurs mid-flush.
      this._batchBuffer = null;
    }

    // Emit all messages from this flush as a single atomic batch so the client
    // never renders intermediate states.
    if (this.ws.readyState !== WS_OPEN) return;
    if (batch.length === 1) {
      this.ws.send(JSON.stringify(batch[0]));
    } else if (batch.length > 1) {
      this.ws.send(JSON.stringify({ type: "batch", messages: batch }));
    }
  }

  _send(msg) {
    if (this._disposed || this.ws.readyState !== WS_OPEN) return;
    // If we're inside a flush, buffer the message into the batch.
    if (this._batchBuffer !== null) {
      this._batchBuffer.push(msg);
      return;
    }
    this.ws.send(JSON.stringify(msg));
  }

  // ISSUE (original): No cleanup hook existed when a client disconnected, leaving
  // all components, closures, and WS listeners retained in memory.
  // FIX: Provide dispose() to release references and stop pending flushes on close.
  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    this.ws.off("message", this._onMessage);
    for (const component of this._registry.values()) {
      component._eventHandlers.clear();
      component._children = [];
    }
    this._registry.clear();
    this._pendingCreates.length = 0;
    this._pendingUpdates.clear();
    this._pendingCallbacks.length = 0;
    this._batchBuffer = null;
  }

  button() {
    return new Button(this);
  }

  text() {
    return new Text(this);
  }

  container() {
    return new Container(this);
  }

  input() {
    return new Input(this);
  }
}

module.exports = { SDK, Component, Button, Text, Container, Input };
