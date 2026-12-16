# Important Code Qualities

1. **Correctness & State Consistency**: Keep server and client state synchronized atomically without subtle drift.
2. **Lifecycle & Ownership**: Make mounting, unmounting, and resource teardown explicit and leak-free by default.
3. **Resilience & Security**: Validate everything crossing the WebSocket boundary, isolate errors, and handle disconnects gracefully.
4. **Developer Ergonomics**: Hide protocol mechanics inside the SDK so app code stays simple and modular.

---

# Code Review Summary

Solid POC—the fluent builder API, post-order create sorting, microtask batching, and local input state for responsive typing are all good foundations. Below are the main issues found and how they were addressed.

## Issues Found & Fixes

### 1. Backend SDK Batching, Update API & Safety (`backend/sdk.js`, `backend/index.js`)
- **Uninitialized `_batchBuffer` crash**: `_batchBuffer` started as `undefined`, making `this._batchBuffer !== null` true before the first flush and throwing on `.push()`. Initialized to `null` and reset in `finally`.
- **Fragile `.update()...flush()` API**: Mutating props without `.update()` caused silent drift, forgetting `.flush()` wedged the component, and `.flush()` bypassed batching. Replaced with automatic microtask-batched updates for props, events (`on`/`off`), and coalesced `children()` (with child & cycle validation).
- **Security & error isolation**: Replaced `{}` event map with `Map` to block prototype-chain dispatch (`toString`/`constructor`), validated incoming messages, separated JSON parse errors from handler errors, added `sdk.dispose()` on disconnect, and added `maxPayload` + WS `error` handlers.

### 2. Explicit Root Mounting & Cascading Destroy (`backend/sdk.js`, `backend/index.js`, `frontend/src/App.tsx`)
- **Orphaned-root workaround**: The client inferred roots by scanning all nodes (`O(N)` per render), causing detached nodes to render at the top level and forcing `index.js` to destroy/recreate `label` and `editBtn` on every edit. Added explicit `sdk.mount(root)` (`{ type: "root", id }`) so the client renders strictly from `rootId`.
- **Manual, non-idempotent teardown**: `destroy()` only removed a single node (requiring 6 manual calls in `handleDelete` and double-destroying edited items) and emitted wasted `create`+`destroy` pairs for never-flushed nodes. Made `destroy()` cascading, idempotent, and silent for unflushed nodes, allowing `index.js` to reuse `label`/`editBtn` and deduplicate styles.

### 3. Frontend Input Sync Bug, WS Resilience & Modularity (`frontend/src/`)
- **2nd+ Todo failed to clear input**: `InputNode` only synced on `[node.props.value]`, so resetting `""` → `""` skipped the effect and left stale text. Added a monotonic `valueVersion` incremented whenever the server pushes `props.value`.
- **WebSocket fragility**: Guarded `ws.send()` with `readyState === WebSocket.OPEN`, added exponential-backoff reconnect with clean state reset, runtime message validation, connection status UI, and `VITE_WS_URL` config.
- **Monolithic `App.tsx`**: Split into `sdk/protocol.ts`, `sdk/useServerUI.ts`, and `sdk/ServerNode.tsx`.

### 4. Tests (`backend/sdk.test.js`)
- Added a zero-dependency `node:test` suite (`cd backend && npm test`) covering batching, `_batchBuffer`, coalescing, cycle detection, cascading/idempotent destroy, prototype-key safety, consecutive input clears, and `dispose()`.

---

## Future Improvements (Out of Scope for This Pass)

- **Fine-grained React subscriptions**: Replace top-level `Map` state with a per-node external store (`useSyncExternalStore`) to avoid tree-wide re-renders.
- **Shared typed protocol**: Move wire schemas into a shared TS/Zod package so server and client cannot drift.
- **Session persistence**: Support session tokens and snapshot resync so reconnects don't reset app state.
- **Security & accessibility**: Add auth/origin checks, rate limiting, style allowlists, keyboard shortcuts (`Enter`/`Escape`), and ARIA attributes.
- **Declarative reconciler**: Layer a lightweight declarative tree diffing API over the imperative protocol for complex apps.
