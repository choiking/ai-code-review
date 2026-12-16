const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { SDK } = require("./sdk");

// Lightweight in-memory WebSocket mock that records outgoing JSON frames.
class MockWebSocket extends EventEmitter {
  constructor() {
    super();
    this.readyState = 1; // OPEN
    this.sent = [];
  }

  send(data) {
    this.sent.push(JSON.parse(data));
  }

  receive(payload) {
    this.emit(
      "message",
      typeof payload === "string" ? payload : JSON.stringify(payload)
    );
  }
}

const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

function flattenMessages(frames) {
  return frames.flatMap((f) => (f.type === "batch" ? f.messages : [f]));
}

test("initial flush creates children before parents and mounts explicit root atomically", async () => {
  const ws = new MockWebSocket();
  const sdk = new SDK(ws);

  const child = sdk.text().text("Hello");
  const root = sdk.container().children(child);
  sdk.mount(root);

  await flushMicrotasks();

  assert.equal(ws.sent.length, 1, "All initial messages should ship in one batch");
  const msgs = flattenMessages(ws.sent);
  assert.deepEqual(
    msgs.map((m) => [m.type, m.id]),
    [
      ["create", child.id],
      ["create", root.id],
      ["root", root.id],
    ]
  );
});

test("regression: calling update/flush or setters before first flush does not crash on _batchBuffer", async () => {
  const ws = new MockWebSocket();
  const sdk = new SDK(ws);

  const label = sdk.text().text("Initial");
  // Previously threw TypeError because _batchBuffer was undefined !== null.
  label.update().text("Updated").flush();

  await flushMicrotasks();

  const msgs = flattenMessages(ws.sent);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].type, "create");
  assert.equal(msgs[0].props.text, "Updated");
});

test("prop, event, and repeated children updates auto-batch and coalesce per tick", async () => {
  const ws = new MockWebSocket();
  const sdk = new SDK(ws);

  const a = sdk.text().text("A");
  const b = sdk.text().text("B");
  const box = sdk.container().children(a);
  sdk.mount(box);
  await flushMicrotasks();
  ws.sent.length = 0;

  // Multiple mutations in one synchronous turn should coalesce into one batch.
  a.text("A1").text("A2");
  a.on("click", () => {});
  box.children(a);
  box.children(a, b);

  await flushMicrotasks();

  assert.equal(ws.sent.length, 1, "Should emit a single atomic batch frame");
  const msgs = flattenMessages(ws.sent);
  assert.equal(msgs.length, 2);

  const updateMsg = msgs.find((m) => m.type === "update" && m.id === a.id);
  assert.deepEqual(updateMsg.props, { text: "A2" });
  assert.deepEqual(updateMsg.events, ["click"]);

  const childrenMsgs = msgs.filter((m) => m.type === "children" && m.id === box.id);
  assert.equal(childrenMsgs.length, 1, "Repeated children() calls should coalesce");
  assert.deepEqual(childrenMsgs[0].children, [a.id, b.id]);
});

test("prevents circular hierarchies and rejects destroyed children", async () => {
  const ws = new MockWebSocket();
  const sdk = new SDK(ws);

  const parent = sdk.container();
  const child = sdk.container();
  parent.children(child);

  assert.throws(() => child.children(parent), /Circular component hierarchy/);
  assert.throws(() => parent.children(parent), /Circular component hierarchy/);

  const doomed = sdk.text().text("bye");
  doomed.destroy();
  assert.throws(() => parent.children(doomed), /destroyed component/);
});

test("cascading & idempotent destroy cleans up subtrees and skips never-created nodes", async () => {
  const ws = new MockWebSocket();
  const sdk = new SDK(ws);

  // Node destroyed before first flush should produce zero wire traffic.
  const ephemeral = sdk.text().text("never sent");
  ephemeral.destroy();
  await flushMicrotasks();
  assert.equal(ws.sent.length, 0);

  // Create a nested tree, flush it, then destroy the container twice.
  const leaf = sdk.text().text("leaf");
  const row = sdk.container().children(leaf);
  const root = sdk.container().children(row);
  sdk.mount(root);
  await flushMicrotasks();
  ws.sent.length = 0;

  root.children();
  row.destroy();
  row.destroy(); // Idempotent second call must not emit duplicate destroys.
  leaf.destroy(); // Already destroyed by cascade.

  await flushMicrotasks();

  const msgs = flattenMessages(ws.sent);
  const destroyedIds = msgs.filter((m) => m.type === "destroy").map((m) => m.id);
  assert.deepEqual(new Set(destroyedIds), new Set([row.id, leaf.id]));
  assert.equal(destroyedIds.length, 2);
  assert.equal(sdk._registry.has(row.id), false);
  assert.equal(sdk._registry.has(leaf.id), false);
  assert.throws(() => leaf.text("nope"), /destroyed component/);
});

test("ignores Object.prototype event names and isolates handler errors", async () => {
  const ws = new MockWebSocket();
  const sdk = new SDK(ws);

  let clicks = 0;
  const btn = sdk.button().text("Boom").on("click", () => {
    clicks += 1;
    throw new Error("boom");
  });
  await flushMicrotasks();

  const origError = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args.join(" "));
  try {
    // Malicious prototype keys and malformed JSON should be safely ignored.
    assert.doesNotThrow(() => {
      ws.receive({ type: "event", id: btn.id, event: "toString", payload: null });
      ws.receive({ type: "event", id: btn.id, event: "constructor", payload: null });
      ws.receive("{invalid json");
    });

    // Throwing handler should be caught and logged distinctly from JSON parse errors.
    ws.receive({ type: "event", id: btn.id, event: "click", payload: null });
  } finally {
    console.error = origError;
  }

  assert.equal(clicks, 1);
  assert.match(logged[0], /Failed to parse client message/);
  assert.match(logged[1], /Error in "click" handler/);
});

test("Input syncs server _props.value on change and emits updates on consecutive clears", async () => {
  const ws = new MockWebSocket();
  const sdk = new SDK(ws);

  let latest = "";
  const input = sdk.input().on("change", (v) => {
    latest = v;
  });
  await flushMicrotasks();
  ws.sent.length = 0;

  // 1st entry and clear
  ws.receive({ type: "event", id: input.id, event: "change", payload: "Buy milk" });
  assert.equal(latest, "Buy milk");
  assert.equal(input._props.value, "Buy milk");
  input.value("");
  await flushMicrotasks();

  let msgs = flattenMessages(ws.sent);
  assert.equal(msgs.length, 1);
  assert.deepEqual(msgs[0], { type: "update", id: input.id, props: { value: "" } });
  ws.sent.length = 0;

  // 2nd entry and clear
  ws.receive({ type: "event", id: input.id, event: "change", payload: "Walk dog" });
  assert.equal(latest, "Walk dog");
  assert.equal(input._props.value, "Walk dog");
  input.value("");
  await flushMicrotasks();

  msgs = flattenMessages(ws.sent);
  assert.equal(msgs.length, 1);
  assert.deepEqual(msgs[0], { type: "update", id: input.id, props: { value: "" } });
});

test("dispose() clears registry and ignores subsequent incoming messages", async () => {
  const ws = new MockWebSocket();
  const sdk = new SDK(ws);

  let called = false;
  const btn = sdk.button().on("click", () => {
    called = true;
  });
  await flushMicrotasks();

  sdk.dispose();
  assert.equal(sdk._registry.size, 0);

  ws.receive({ type: "event", id: btn.id, event: "click", payload: null });
  assert.equal(called, false);
});
