const { WebSocketServer } = require("ws");
const { SDK } = require("./sdk");

const PORT = Number(process.env.PORT) || 3000;

// ISSUE (original): Repeated inline style objects were duplicated across handlers,
// making visual updates error-prone and cluttering application logic.
// FIX: Centralize reusable style tokens for the Todo app.
const STYLES = {
  app: {
    padding: "32px",
    fontFamily: "sans-serif",
    maxWidth: "420px",
    margin: "40px auto",
  },
  title: {
    fontSize: "24px",
    fontWeight: "bold",
    marginBottom: "16px",
    display: "block",
  },
  inputRow: {
    display: "flex",
    gap: "8px",
    marginBottom: "16px",
  },
  input: {
    flex: "1",
    padding: "8px",
    fontSize: "14px",
    border: "1px solid #ccc",
    borderRadius: "4px",
  },
  primaryBtn: {
    padding: "8px 16px",
    cursor: "pointer",
    borderRadius: "4px",
    border: "none",
    background: "#4f46e5",
    color: "#fff",
    fontSize: "14px",
  },
  todoList: {
    display: "flex",
    flexDirection: "column",
    gap: "8px",
  },
  todoItem: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    padding: "10px",
    border: "1px solid #e5e7eb",
    borderRadius: "4px",
    background: "#fafafa",
  },
  todoLabel: {
    flex: "1",
  },
  editInput: {
    flex: "1",
    padding: "6px",
    fontSize: "14px",
    border: "1px solid #4f46e5",
    borderRadius: "4px",
  },
  secondarySmallBtn: {
    padding: "4px 10px",
    cursor: "pointer",
    borderRadius: "4px",
    border: "1px solid #ccc",
    background: "#fff",
    fontSize: "12px",
  },
  primarySmallBtn: {
    padding: "4px 10px",
    cursor: "pointer",
    borderRadius: "4px",
    border: "none",
    background: "#4f46e5",
    color: "#fff",
    fontSize: "12px",
  },
};

// ISSUE (original): No payload size limit or error handler on the WebSocketServer,
// allowing arbitrarily large frames and unhandled 'error' events that crash Node.
// FIX: Cap incoming frame size (64 KB) and handle server/socket errors explicitly.
const wss = new WebSocketServer({ port: PORT, maxPayload: 64 * 1024 });

wss.on("error", (err) => {
  console.error("WebSocket server error:", err);
});

wss.on("connection", (ws) => {
  console.log("Client connected");

  const sdk = new SDK(ws);
  const todos = []; // { text, container, label, editBtn, deleteBtn, editInput?, saveBtn? }
  let currentInputValue = "";

  // --- Layout ---
  const title = sdk.text().text("Todo List").style(STYLES.title);

  const input = sdk
    .input()
    .placeholder("What needs to be done?")
    .style(STYLES.input)
    .on("change", (value) => {
      if (typeof value === "string") currentInputValue = value;
    });

  const addButton = sdk
    .button()
    .text("Add")
    .style(STYLES.primaryBtn)
    .on("click", handleAdd);

  const inputRow = sdk.container().style(STYLES.inputRow);
  const todoList = sdk.container().style(STYLES.todoList);
  const app = sdk.container().style(STYLES.app);

  inputRow.children(input, addButton);
  app.children(title, inputRow, todoList);

  // ISSUE (original): No explicit root was declared, so the client inferred roots
  // from unparented nodes and rendered any detached node at the top level.
  // FIX: Mount `app` explicitly as the single root of this session's UI tree.
  sdk.mount(app);

  // --- Handlers ---
  function handleAdd() {
    const text = currentInputValue.trim();
    if (!text) return;

    currentInputValue = "";
    // Auto-batched prop update: ships in the same atomic batch as the new todo nodes.
    input.value("");

    const todo = { text };
    const label = sdk.text().text(text).style(STYLES.todoLabel);
    const editBtn = sdk
      .button()
      .text("Edit")
      .style(STYLES.secondarySmallBtn)
      .on("click", () => handleEdit(todo));
    const deleteBtn = sdk
      .button()
      .text("Delete")
      .style(STYLES.secondarySmallBtn)
      .on("click", () => handleDelete(todo));
    const container = sdk.container().style(STYLES.todoItem);

    container.children(label, editBtn, deleteBtn);
    Object.assign(todo, { label, editBtn, deleteBtn, container });
    todos.push(todo);
    todoList.children(...todos.map((t) => t.container));
  }

  function handleEdit(todo) {
    // Guard against re-entering edit mode if already editing.
    if (todo.editInput) return;

    const editState = { value: todo.text };

    const editInput = sdk
      .input()
      .value(todo.text)
      .style(STYLES.editInput)
      .on("change", (value) => {
        if (typeof value === "string") editState.value = value;
      });

    const saveBtn = sdk
      .button()
      .text("Save")
      .style(STYLES.primarySmallBtn)
      .on("click", () => handleSave(todo, editInput, saveBtn, editState));

    // ISSUE (original): handleEdit had to destroy `label` and `editBtn` (and
    // handleSave had to recreate them) solely to stop them from becoming orphaned
    // roots on the client.
    // FIX: With explicit sdk.mount(app), detached nodes are not rendered as roots,
    // so we can cleanly swap children and reuse `label` & `editBtn` on save.
    todo.container.children(editInput, saveBtn, todo.deleteBtn);
    todo.editInput = editInput;
    todo.saveBtn = saveBtn;
  }

  function handleSave(todo, editInput, saveBtn, editState) {
    const newText = editState.value.trim() || todo.text;
    todo.text = newText;

    // Update the existing label in place and re-attach view-mode controls.
    todo.label.text(newText);
    todo.container.children(todo.label, todo.editBtn, todo.deleteBtn);

    // Destroy only the temporary edit controls.
    editInput.destroy();
    saveBtn.destroy();
    delete todo.editInput;
    delete todo.saveBtn;
  }

  function handleDelete(todo) {
    const idx = todos.indexOf(todo);
    if (idx !== -1) todos.splice(idx, 1);
    todoList.children(...todos.map((t) => t.container));

    // ISSUE (original): Callers had to manually destroy all 6 child/container nodes
    // individually, and deleting an item during edit mode double-destroyed already
    // destroyed `label` and `editBtn`.
    // FIX: container.destroy() cascades to all currently mounted children, and
    // destroy() is idempotent so cleaning up detached view nodes (when deleted
    // mid-edit) is safe and never emits duplicate destroy messages.
    todo.container.destroy();
    todo.label.destroy();
    todo.editBtn.destroy();
  }

  ws.on("error", (err) => {
    console.error("WebSocket client error:", err);
  });

  ws.on("close", () => {
    console.log("Client disconnected");
    // Release component registry, closures, and listeners for this session.
    sdk.dispose();
  });
});

function shutdown() {
  wss.close(() => process.exit(0));
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

console.log(`WebSocket server running on ws://localhost:${PORT}`);
