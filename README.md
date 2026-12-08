# CRDT Notes

**Local-first collaborative notes powered by a from-scratch CRDT — no server, no account, no install.**

Open the demo in two browser tabs and type in both: the tabs stay in sync with nothing in between. Go offline, keep editing, reconnect — your queued edits merge automatically and nothing is lost.

🔗 **Live demo:** https://shunichi19990314-oss.github.io/crdt-notes/

## What's new

Most "collaborative editor" demos hide the hard part behind a server (ShareDB, Liveblocks, Firebase) or ship a 100 KB CRDT library (Yjs, Automerge). This project does the opposite:

- **The CRDT is written from scratch in ~200 lines** (`crdt.js`) — an RGA (Replicated Growable Array) with Lamport timestamps, tombstones, out-of-order delivery buffering, and snapshot sync. No dependency, no build step.
- **Sync is peer-to-peer inside one browser** via `BroadcastChannel` — the transport is a web platform API, not a backend.
- **Offline is a first-class demo, not an edge case:** an offline toggle queues your ops and replays them on reconnect; a late-joining tab catches up from a snapshot.
- **Convergence is proven, not assumed:** 18 tests cover shuffled delivery order, three-way convergence, concurrent insert/delete, deletes arriving before their insert, and 1,080-character documents.

## How it works

Every character is a node in a tree:

- `id = [Lamport clock, site id]` — globally unique and totally ordered.
- `left` — the node this character was inserted after (`null` = start of document).
- A node's children are the characters inserted directly after it, ordered by id descending. The visible text is a pre-order depth-first traversal, skipping deleted nodes (tombstones).

Because the tree is fully determined by the *set* of operations, every replica that has seen the same ops produces the exact same text — regardless of delivery order. Deletes never remove a node; they flip a flag, so a delete that arrives before its insert is remembered and applied when the character shows up.

Local edits are turned into operations by diffing the textarea (common prefix/suffix), then broadcast as JSON ops. A simulated peer (a second replica typing in the same page) lets you watch convergence happen in a single tab.

## Features

- Live multi-tab sync via `BroadcastChannel` (same browser, zero server)
- Offline mode with queued ops + snapshot catch-up on reconnect
- Presence: named peers with colors and heartbeats
- Simulated peer that types into the shared document
- Replica inspector: Lamport clock, node count, tombstones, queued ops, live op log
- Export / import JSON snapshots
- Persistence in `localStorage` (your notes never leave this device)
- English UI with a 日本語 toggle

## Usage

1. Open the [live demo](https://shunichi19990314-oss.github.io/crdt-notes/) (or `index.html` — it also works from `file://`, except `BroadcastChannel` sync needs two tabs of the same origin).
2. Type. Open a second tab and type there too — both stay in sync.
3. Try **📴 Go offline**, edit, then **🔌 Reconnect** and watch the merge.
4. Try **🤖 Simulated peer** to see a second replica type into the same note.

## Development

```sh
npm test   # node:test — 18 tests, no dependencies
```

## Files

| File | What it is |
|---|---|
| `crdt.js` | The RGA text CRDT: insert/delete ops, convergence, snapshots |
| `app.js` | Tab replica, BroadcastChannel sync, presence, offline queue, UI |
| `index.html` / `styles.css` | The demo UI (English + Japanese toggle) |
| `tests/crdt.test.js` | Convergence and edge-case tests |

## 日本語の説明

サーバもアカウントも不要の、ローカルファーストな共同編集ノートです。CRDT（RGA）を約200行で自作し、タブ間の同期は `BroadcastChannel` だけで行います。2つのタブで同時に編集しても、オフラインで編集してから再接続しても、すべてのタブが同じテキストに収束します。操作ログとレプリカの状態（Lamport時計・ノード数・墓石数）を画面で確認でき、疑似ピアによるデモも内蔵しています。ノートは `localStorage` に保存され、このデバイスの外に出ることはありません。

## License

MIT
