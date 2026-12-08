// crdt-notes — a from-scratch RGA (Replicated Growable Array) text CRDT.
// Zero dependencies, no server: replicas converge by applying the same set
// of operations in any order.
//
// Model
// -----
// Every character is a node: { id, left, char, deleted }.
//   id   = [lamportClock, siteId]  — globally unique, totally ordered.
//   left = id of the node this character was inserted after (null = start).
// The document is a tree: a node's children are the characters inserted
// directly after it, ordered by id descending. The visible text is a
// pre-order depth-first traversal of that tree, skipping deleted nodes
// (tombstones). Because the tree is fully determined by the *set* of
// operations, every replica that has seen the same ops produces the exact
// same text — regardless of delivery order. That is convergence, and it is
// what makes offline editing + later merge work without conflicts.
//
// Deletes never remove a node: they flip `deleted`. A delete of a node a
// replica has not seen yet is remembered and applied when the node arrives.

export function compareId(a, b) {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] < b[1]) return -1;
  if (a[1] > b[1]) return 1;
  return 0;
}

export function idKey(id) {
  return `${id[0]}@${id[1]}`;
}

export function parseIdKey(key) {
  const at = key.lastIndexOf('@');
  return [Number(key.slice(0, at)), key.slice(at + 1)];
}

export class RgaText {
  constructor(siteId) {
    this.site = siteId;
    this.clock = 0;
    // key -> { id, leftKey, char, deleted }
    this.nodes = new Map();
    // Op ids already applied (prevents double-apply on re-delivery).
    this.seen = new Set();
    // Ops whose causal dependency has not arrived yet.
    this.pendingInserts = [];
    // Deletes of nodes that have not arrived yet.
    this.pendingDeletes = new Set();
  }

  // --- local operations (create an op and apply it) ---

  insertLocal(index, char) {
    const visible = this.visibleNodes();
    const leftNode = index <= 0 ? null : visible[Math.min(index, visible.length) - 1];
    this.clock += 1;
    const op = {
      type: 'insert',
      id: [this.clock, this.site],
      left: leftNode ? idKey(leftNode.id) : null,
      char,
    };
    this.applyOp(op);
    return op;
  }

  deleteLocal(index) {
    const visible = this.visibleNodes();
    const node = visible[index];
    if (!node) return null;
    const op = { type: 'delete', id: node.id };
    this.applyOp(op);
    return op;
  }

  // --- remote operations ---

  applyOp(op) {
    if (op.type === 'insert') {
      const key = idKey(op.id);
      if (this.seen.has(key)) return false;
      this.seen.add(key);
      this.clock = Math.max(this.clock, op.id[0]);
      if (op.left !== null && !this.nodes.has(op.left)) {
        // The parent has not arrived yet; buffer until it does.
        this.pendingInserts.push(op);
        return true;
      }
      this.nodes.set(key, { id: op.id, leftKey: op.left, char: op.char, deleted: false });
      if (this.pendingDeletes.has(key)) {
        this.nodes.get(key).deleted = true;
        this.pendingDeletes.delete(key);
      }
      this.flushPending();
      return true;
    }
    if (op.type === 'delete') {
      const key = idKey(op.id);
      if (this.seen.has(`del:${key}`)) return false;
      this.seen.add(`del:${key}`);
      const node = this.nodes.get(key);
      if (node) node.deleted = true;
      else this.pendingDeletes.add(key);
      return true;
    }
    return false;
  }

  flushPending() {
    let progressed = true;
    while (progressed) {
      progressed = false;
      const stillPending = [];
      for (const op of this.pendingInserts) {
        if (op.left === null || this.nodes.has(op.left)) {
          this.nodes.set(idKey(op.id), { id: op.id, leftKey: op.left, char: op.char, deleted: false });
          if (this.pendingDeletes.has(idKey(op.id))) {
            this.nodes.get(idKey(op.id)).deleted = true;
            this.pendingDeletes.delete(idKey(op.id));
          }
          progressed = true;
        } else {
          stillPending.push(op);
        }
      }
      this.pendingInserts = stillPending;
    }
  }

  // --- reading ---

  // All nodes in document order (including tombstones).
  orderedNodes() {
    const children = new Map(); // leftKey ('root' for null) -> [node]
    for (const node of this.nodes.values()) {
      const parent = node.leftKey === null ? 'root' : node.leftKey;
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(node);
    }
    for (const list of children.values()) {
      list.sort((a, b) => compareId(b.id, a.id)); // higher id first
    }
    const out = [];
    const visit = (parentKey) => {
      for (const node of children.get(parentKey) || []) {
        out.push(node);
        visit(idKey(node.id));
      }
    };
    visit('root');
    return out;
  }

  visibleNodes() {
    return this.orderedNodes().filter((n) => !n.deleted);
  }

  toString() {
    return this.visibleNodes().map((n) => n.char).join('');
  }

  get length() {
    return this.visibleNodes().length;
  }

  // --- snapshots (for a late-joining replica) ---

  snapshot() {
    return {
      site: this.site,
      clock: this.clock,
      nodes: [...this.nodes.values()].map((n) => ({
        id: n.id, left: n.leftKey, char: n.char, deleted: n.deleted,
      })),
    };
  }

  applySnapshot(snap) {
    this.clock = Math.max(this.clock, snap.clock || 0);
    for (const n of snap.nodes || []) {
      const key = idKey(n.id);
      if (this.seen.has(key)) {
        const existing = this.nodes.get(key);
        if (existing && n.deleted) existing.deleted = true;
        continue;
      }
      this.seen.add(key);
      this.nodes.set(key, { id: n.id, leftKey: n.left, char: n.char, deleted: !!n.deleted });
    }
    this.flushPending();
    for (const key of [...this.pendingDeletes]) {
      const node = this.nodes.get(key);
      if (node) { node.deleted = true; this.pendingDeletes.delete(key); }
    }
  }

  stats() {
    let tombstones = 0;
    for (const n of this.nodes.values()) if (n.deleted) tombstones += 1;
    return {
      site: this.site,
      clock: this.clock,
      nodes: this.nodes.size,
      characters: this.length,
      tombstones,
      pending: this.pendingInserts.length,
    };
  }
}

// Diff two strings into { removed: [start, end), added: string } using a
// common prefix / suffix. Used to turn a textarea edit into CRDT ops.
export function diffStrings(oldStr, newStr) {
  let start = 0;
  while (
    start < oldStr.length && start < newStr.length &&
    oldStr[start] === newStr[start]
  ) start += 1;
  let oldEnd = oldStr.length;
  let newEnd = newStr.length;
  while (
    oldEnd > start && newEnd > start &&
    oldStr[oldEnd - 1] === newStr[newEnd - 1]
  ) { oldEnd -= 1; newEnd -= 1; }
  return {
    start,
    removed: oldStr.slice(start, oldEnd),
    added: newStr.slice(start, newEnd),
  };
}
