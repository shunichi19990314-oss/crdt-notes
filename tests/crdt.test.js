import test from 'node:test';
import assert from 'node:assert/strict';
import { RgaText, compareId, diffStrings } from '../crdt.js';

function replica(site) {
  return new RgaText(site);
}

function typeText(doc, text) {
  const ops = [];
  for (const ch of text) {
    ops.push(doc.insertLocal(doc.length, ch));
  }
  return ops;
}

function applyAll(doc, ops) {
  for (const op of ops) doc.applyOp(op);
}

// Deterministic shuffle (mulberry32) so tests are stable.
function shuffled(arr, seed) {
  const out = [...arr];
  let s = seed;
  const rand = () => {
    s |= 0; s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

test('insert at end, start and middle', () => {
  const doc = replica('a');
  typeText(doc, 'ac');
  doc.insertLocal(1, 'b');
  assert.equal(doc.toString(), 'abc');
  doc.insertLocal(0, '!');
  assert.equal(doc.toString(), '!abc');
});

test('delete removes the character and keeps the rest', () => {
  const doc = replica('a');
  typeText(doc, 'hello');
  doc.deleteLocal(1);
  assert.equal(doc.toString(), 'hllo');
  assert.equal(doc.deleteLocal(99), null);
  assert.equal(doc.toString(), 'hllo');
});

test('two replicas converge when ops arrive in the same order', () => {
  const a = replica('a');
  const b = replica('b');
  const ops = typeText(a, 'hello');
  applyAll(b, ops);
  assert.equal(b.toString(), 'hello');
  const op2 = b.deleteLocal(1);
  a.applyOp(op2);
  assert.equal(a.toString(), 'hllo');
  assert.equal(b.toString(), 'hllo');
});

test('convergence under shuffled delivery order', () => {
  const a = replica('a');
  const b = replica('b');
  const opsA = typeText(a, 'concurrent');
  const opsB = [];
  for (const ch of 'editing!') opsB.push(b.insertLocal(b.length, ch));
  // Cross-deliver in different shuffled orders.
  applyAll(a, shuffled(opsB, 42));
  applyAll(b, shuffled(opsA, 7));
  assert.equal(a.toString(), b.toString());
  assert.equal(a.length, 10 + 8);
});

test('three replicas converge with shuffled interleaved ops', () => {
  const docs = [replica('a'), replica('b'), replica('c')];
  const allOps = [];
  const texts = ['alpha', 'beta!', 'gamma?'];
  docs.forEach((d, i) => {
    for (const ch of texts[i]) allOps.push(d.insertLocal(d.length, ch));
  });
  // Each replica receives everyone else's ops in a different shuffled order.
  docs.forEach((d, i) => {
    const others = allOps.filter((op) => op.id[1] !== d.site);
    applyAll(d, shuffled(others, 100 + i));
  });
  const s = docs[0].toString();
  assert.equal(docs[1].toString(), s);
  assert.equal(docs[2].toString(), s);
  assert.equal(s.length, 5 + 5 + 6);
});

test('concurrent inserts at the same position have a deterministic order', () => {
  const a = replica('a');
  const b = replica('b');
  applyAll(b, typeText(a, 'X')); // shared starting document
  const opA = a.insertLocal(1, '1');
  const opB = b.insertLocal(1, '2');
  a.applyOp(opB);
  b.applyOp(opA);
  assert.equal(a.toString(), b.toString());
  // Both inserted after X with clock 2; site 'b' > 'a', so '2' comes first.
  assert.equal(a.toString(), 'X21');
});

test('concurrent insert vs delete converges', () => {
  const a = replica('a');
  const b = replica('b');
  const ops = typeText(a, 'abc');
  applyAll(b, ops);
  const del = a.deleteLocal(1); // delete 'b'
  const ins = b.insertLocal(1, 'Z'); // insert 'Z' after 'a'
  a.applyOp(ins);
  b.applyOp(del);
  assert.equal(a.toString(), b.toString());
  assert.equal(a.toString(), 'aZc');
});

test('delete is idempotent and duplicate ops are ignored', () => {
  const a = replica('a');
  const b = replica('b');
  const ops = typeText(a, 'dup');
  applyAll(b, ops);
  applyAll(b, ops); // deliver twice
  assert.equal(b.toString(), 'dup');
  const del = a.deleteLocal(0);
  b.applyOp(del);
  b.applyOp(del);
  assert.equal(b.toString(), 'up');
});

test('insert after a deleted node still lands in the right place', () => {
  const a = replica('a');
  typeText(a, 'ab');
  a.deleteLocal(0); // tombstone 'a'
  a.insertLocal(0, 'Z'); // insert at visible start -> after tombstone 'a'
  assert.equal(a.toString(), 'Zb');
  const b = replica('b');
  applyAll(b, [...a.nodes.values()].map((n) => ({
    type: 'insert', id: n.id, left: n.leftKey, char: n.char,
  })));
  // Replay deletes too: apply snapshot instead for a full check.
  const c = replica('c');
  c.applySnapshot(a.snapshot());
  assert.equal(c.toString(), 'Zb');
  assert.equal(c.stats().tombstones, 1);
});

test('delete arriving before its insert is remembered', () => {
  const a = replica('a');
  const ops = typeText(a, 'hi');
  const del = a.deleteLocal(0);
  const b = replica('b');
  b.applyOp(del); // delete first: node unknown yet
  applyAll(b, ops); // inserts arrive later
  assert.equal(b.toString(), 'i');
});

test('insert arriving before its parent is buffered, then flushed', () => {
  const a = replica('a');
  const ops = typeText(a, 'abc');
  const b = replica('b');
  applyAll(b, shuffled(ops, 3)); // 'b'/'c' may arrive before 'a'
  assert.equal(b.toString(), 'abc');
  assert.equal(b.stats().pending, 0);
});

test('unicode and emoji survive round-trips', () => {
  const a = replica('a');
  const b = replica('b');
  const ops = typeText(a, 'こんにちは🌍!');
  applyAll(b, shuffled(ops, 11));
  assert.equal(a.toString(), b.toString());
  assert.equal(b.toString(), 'こんにちは🌍!');
});

test('large document converges', () => {
  const a = replica('a');
  const b = replica('b');
  const text = 'lorem ipsum dolor sit amet '.repeat(40); // 1080 chars
  const ops = typeText(a, text);
  applyAll(b, shuffled(ops, 99));
  assert.equal(b.toString(), text);
  assert.equal(b.length, 1080);
});

test('snapshot export/import round-trips the document', () => {
  const a = replica('a');
  typeText(a, 'snapshot me');
  a.deleteLocal(0);
  const b = replica('b');
  b.applySnapshot(a.snapshot());
  assert.equal(b.toString(), a.toString());
  assert.equal(b.stats().nodes, a.stats().nodes);
  // Both replicas keep working after the snapshot.
  const op = b.insertLocal(b.length, '!');
  a.applyOp(op);
  assert.equal(a.toString(), 'napshot me!');
});

test('lamport clock advances on received ops', () => {
  const a = replica('a');
  const b = replica('b');
  const ops = typeText(a, 'abc'); // a.clock = 3
  applyAll(b, ops);
  assert.equal(b.clock, 3);
  const op = b.insertLocal(3, 'd');
  assert.equal(op.id[0], 4); // clock continued past received ops
});

test('compareId orders by lamport then site', () => {
  assert.ok(compareId([1, 'a'], [2, 'a']) < 0);
  assert.ok(compareId([2, 'a'], [2, 'b']) < 0);
  assert.equal(compareId([2, 'b'], [2, 'b']), 0);
});

test('diffStrings finds prefix/suffix changes', () => {
  assert.deepEqual(diffStrings('hello', 'hallo'), { start: 1, removed: 'e', added: 'a' });
  assert.deepEqual(diffStrings('abc', 'aXYZc'), { start: 1, removed: 'b', added: 'XYZ' });
  assert.deepEqual(diffStrings('abc', 'abc'), { start: 3, removed: '', added: '' });
  assert.deepEqual(diffStrings('', 'new'), { start: 0, removed: '', added: 'new' });
  assert.deepEqual(diffStrings('old', ''), { start: 0, removed: 'old', added: '' });
});

test('offline edits merge without loss', () => {
  // Simulate: two tabs edit while "offline", then exchange ops.
  const a = replica('a');
  const b = replica('b');
  const base = typeText(a, 'base text');
  applyAll(b, base);
  const opsA = [a.insertLocal(0, '['), a.insertLocal(a.length, ']')];
  const delB = b.deleteLocal(5);
  const opsB = [b.insertLocal(5, '*'), delB].filter(Boolean);
  applyAll(a, opsB);
  applyAll(b, opsA);
  assert.equal(a.toString(), b.toString());
  assert.ok(a.toString().includes('['));
  assert.ok(a.toString().includes(']'));
  assert.ok(a.toString().includes('*'));
});
