'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { EventEmitter } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { createPlanReader, inspectPlanTail, readPlanTail, TAIL_BYTES } = require('../src/plan.cjs');
const { createDesktopUnreadReader, extractUnreadState, readUnreadState, watchDesktopUnread } =
  require('../src/desktop-unread.cjs');
const { ACTION, createDockController } = require('../src/streamdock.cjs');
const { linesFor } = require('../src/draw.cjs');
const { SessionMonitor } = require('../src/state.cjs');

function fixtures(t) {
  const parent = fs.realpathSync(tmpdir());
  const root = fs.mkdtempSync(path.join(parent, 'codex-status-read-'));
  t.after(() => {
    const folder = fs.realpathSync(root);
    assert.equal(path.dirname(folder), parent);
    assert.match(path.basename(folder), /^codex-status-read-/);
    fs.rmSync(folder, { recursive: true });
  });
  return root;
}

function record(type, payload) {
  return JSON.stringify({ type, payload }) + '\n';
}

function transcript(turnId, mode = 'plan', complete = true) {
  return record('turn_context', { turn_id: turnId, collaboration_mode: { mode } })
    + record('response_item', {
      type: 'message', role: 'assistant', phase: 'final_answer',
      content: [{ text: '<proposed_plan>\nA plan for the fixture\n</proposed_plan>' }],
    })
    + (complete ? record('event_msg', { type: 'task_complete', turn_id: turnId }) : '');
}

async function until(predicate) {
  for (let tries = 0; tries < 200; tries += 1) {
    if (predicate()) return;
    await delay(10);
  }
  assert.fail('The expected display update did not arrive');
}

test('tail classification needs an ended Plan turn and respects the local path and byte cap', async t => {
  const root = fixtures(t);
  const sessions = path.join(root, 'sessions');
  fs.mkdirSync(sessions);
  const event = { sessionId: 'chat', turnId: 'turn', transcriptPath: path.join(sessions, 'rollout-chat.jsonl') };
  const buffer = Buffer.alloc(TAIL_BYTES);
  assert.equal(inspectPlanTail(Buffer.from(transcript('turn', 'plan', false)), 'turn'), 'incomplete');
  assert.equal(inspectPlanTail(Buffer.from(transcript('past') + transcript('turn', 'default')), 'turn'), 'complete');
  fs.writeFileSync(event.transcriptPath, transcript('turn'));
  assert.equal(await readPlanTail(sessions, event, buffer), 'plan');
  const other = path.join(root, 'rollout-chat.jsonl');
  fs.copyFileSync(event.transcriptPath, other);
  assert.equal(await readPlanTail(sessions, { ...event, transcriptPath: other }, buffer), 'complete');
  assert.equal(await readPlanTail(sessions, { ...event, sessionId: 'other' }, buffer), 'complete');
  fs.writeFileSync(event.transcriptPath, transcript('turn', 'plan', false)
    + record('event_msg', { type: 'other', content: 'x'.repeat(TAIL_BYTES) })
    + record('event_msg', { type: 'task_complete', turn_id: 'turn' }));
  assert.equal(await readPlanTail(sessions, event, buffer), 'complete');
});

test('parallel Stops retry independently and share a single tail buffer', async t => {
  const buffers = new Set();
  const passes = new Map();
  let reading = 0;
  const reader = createPlanReader({
    deadline: 900, retryAfter: 25,
    async read(_root, { sessionId }, buffer) {
      buffers.add(buffer);
      assert.equal(++reading, 1);
      const pass = (passes.get(sessionId) ?? 0) + 1;
      passes.set(sessionId, pass);
      await delay(sessionId === 'b' ? 50 : 1);
      reading -= 1;
      return sessionId === 'a' ? (pass === 1 ? 'incomplete' : 'plan') : 'complete';
    },
  });
  t.after(() => reader.close());
  const result = id => new Promise(resolve => reader.classify({ sessionId: id }, () => true, resolve));
  assert.deepEqual(await Promise.all([result('a'), result('b')]), [true, false]);
  assert.equal(buffers.size, 1);
  assert.equal(passes.get('a'), 2);
  assert.equal(passes.get('b'), 1);
});

test('a blocked read falls back once and its late result is discarded', async t => {
  let release;
  const reader = createPlanReader({ deadline: 30, read: () => new Promise(resolve => { release = resolve; }) });
  t.after(() => reader.close());
  const results = [];
  reader.classify({ sessionId: 'blocked' }, () => true, result => results.push(result));
  await until(() => results.length);
  assert.deepEqual(results, [false]);
  release('plan');
  await delay(5);
  assert.deepEqual(results, [false]);
});

test('the controller displays a parallel Plan wait and ignores a result from a retired turn', async t => {
  const root = fixtures(t);
  const reader = createPlanReader({ sessionsRoot: root, deadline: 1_000, retryAfter: 20 });
  let now = 1_000;
  const monitor = new SessionMonitor({ clock: () => now });
  const opened = [];
  const dock = createDockController(() => true, {
    monitor, planReader: reader, draw: () => Buffer.from('image'), navigate: async id => opened.push(id),
  });
  t.after(() => dock.close());
  const key = { action: ACTION, context: 'key' };
  dock.action({ ...key, event: 'willAppear' });
  const send = (kind, sessionId, turnId, more = {}) => dock.event({
    kind, sessionId, turnId, at: ++now, ...more,
  });
  for (const [id, mode] of [['plan', 'plan'], ['plain', 'default'], ['retired', 'plan']]) {
    const file = path.join(root, 'rollout-' + id + '.jsonl');
    fs.writeFileSync(file, transcript('old', mode));
    send('modelCompleted', id, 'old');
    send('stop', id, 'old', { transcriptPath: file });
  }
  send('modelStart', 'retired', 'new');
  await until(() => monitor.view().waiting === 1 && monitor.view().unviewed === 1);
  assert.deepEqual(linesFor(monitor.view()), ['1/1']);
  dock.action({ ...key, event: 'keyUp' });
  await until(() => opened.length);
  assert.deepEqual(opened, ['plan']);
  assert.equal(monitor.view().waiting, 1);
  send('modelStart', 'plan', 'new');
  assert.deepEqual(linesFor(monitor.view()), ['1/2']);
});

const FIELD = 'electron-thread-read-state-v1';
const saved = unreadByIdentity => JSON.stringify({
  decoy: [{ [FIELD]: 'nested value', text: 'A quoted " brace {' }],
  [FIELD]: { version: 1, unreadByIdentity },
});

test('only the top-level unread state is parsed and malformed snapshots are refused', () => {
  const sample = saved({ account: { local: ['a'] } });
  assert.deepEqual(extractUnreadState(Buffer.from(sample)), { account: { local: ['a'] } });
  assert.throws(() => extractUnreadState(Buffer.from(sample.slice(0, -1))));
  assert.throws(() => extractUnreadState(Buffer.from(saved({ account: { local: false } }))));
  assert.throws(() => extractUnreadState(Buffer.from('{' + JSON.stringify(FIELD) + ':[],' + sample.slice(1))));
});

test('same-window read changes clear only the opened chat and stop the file watcher', async t => {
  const root = fixtures(t);
  const file = path.join(root, '.codex-global-state.json');
  fs.writeFileSync(file, saved({ account: { host: ['first', 'second', 'unrelated'] } }));
  const monitor = new SessionMonitor();
  let reads = 0;
  let readErrors = 0;
  let stopped = 0;
  const dock = createDockController(() => true, {
    monitor, draw: () => Buffer.from('image'),
    watchUnread(completions, acknowledge) {
      const watch = watchDesktopUnread(completions, acknowledge, {
        filename: file, interval: 30, async read(...args) {
          try {
            const state = await readUnreadState(...args);
            reads += 1;
            return state;
          } catch (error) {
            readErrors += 1;
            throw error;
          }
        },
      });
      return {
        refresh: watch.refresh, get available() { return watch.available; },
        stop() { stopped += 1; watch.stop(); },
      };
    },
  });
  t.after(() => dock.close());
  let now = Date.now();
  const send = (kind, sessionId) => dock.event({ kind, sessionId, turnId: 'turn', at: ++now });
  dock.action({ action: ACTION, context: 'key', event: 'willAppear' });
  send('start', 'one');
  send('start', 'two');
  for (const id of ['first', 'second']) {
    send('modelCompleted', id);
    send('stop', id);
  }
  assert.deepEqual(linesFor(monitor.view()), ['2/2']);
  await until(() => reads === 1);
  function replace(content) {
    const replacement = path.join(root, 'replacement');
    fs.writeFileSync(replacement, content);
    fs.renameSync(replacement, file);
  }
  const change = ids => replace(saved({ account: { host: ids } }));
  change(['first', 'second']);
  await until(() => reads >= 2);
  assert.equal(monitor.view().unviewed, 2);
  replace('{');
  await until(() => readErrors >= 1);
  assert.equal(monitor.view().unviewed, 2);
  change(['second']);
  await until(() => monitor.view().unviewed === 1);
  assert.deepEqual(linesFor(monitor.view()), ['1/2']);
  assert.equal(monitor.view().targetSessionId, 'second');
  change([]);
  await until(() => monitor.view().unviewed === 0);
  assert.deepEqual(linesFor(monitor.view()), ['2']);
  assert.equal(stopped, 1);
});
test('completions absent from the desktop unread list clear without a file change', async t => {
  const monitor = new SessionMonitor();
  let reads = 0;
  let closed = 0;
  const dock = createDockController(() => true, {
    monitor, draw: () => Buffer.from('image'),
    watchUnread(completions, acknowledge) {
      return watchDesktopUnread(completions, acknowledge, {
        interval: 5, settleMs: 65,
        read() {
          reads += 1;
          return { account: { host: [] } };
        },
        watch() {
          const watcher = new EventEmitter();
          watcher.close = () => { closed += 1; };
          return watcher;
        },
      });
    },
  });
  t.after(() => dock.close());
  let now = Date.now();
  const send = (kind, sessionId) => dock.event({ kind, sessionId, turnId: 'turn', at: ++now });
  dock.action({ action: ACTION, context: 'key', event: 'willAppear' });
  send('start', 'running');
  for (const id of ['first', 'second', 'third']) {
    send('modelCompleted', id);
    send('stop', id);
  }
  assert.deepEqual(linesFor(monitor.view()), ['3/1']);
  await until(() => monitor.view().unviewed === 0);
  assert.deepEqual(linesFor(monitor.view()), ['1']);
  assert.equal(monitor.view().state, 'running');
  assert.equal(reads, 2);
  assert.equal(closed, 1);
});

test('a late unread marker remains actionable after the confirmation read', async t => {
  const entry = { sessionId: 'late' };
  const pending = new Map([['late', entry]]);
  let reads = 0;
  let hasUnread = false;
  const watcher = new EventEmitter();
  watcher.close = () => {};
  const unread = watchDesktopUnread(() => pending, acknowledged => {
    assert.deepEqual(acknowledged, [entry]);
    pending.delete('late');
  }, {
    interval: 5, settleMs: 65, watch: () => watcher,
    read() {
      reads += 1;
      return { account: { host: hasUnread ? ['late'] : [] } };
    },
  });
  t.after(() => unread.stop());
  await until(() => reads === 1);
  hasUnread = true;
  await until(() => reads === 2);
  assert.equal(pending.size, 1);
  hasUnread = false;
  unread.refresh();
  await until(() => pending.size === 0);
  assert.equal(reads, 3);
});

test('the current SQLite state keeps a real unread reminder despite a stale JSON file', async t => {
  const root = fixtures(t);
  const file = path.join(root, '.codex-global-state.json');
  const sqlite = path.join(root, '.codex-global-state.sqlite');
  fs.writeFileSync(file, saved({ account: { host: ['legacy-only'] } }));
  fs.writeFileSync(sqlite, '');

  const pending = new Map(['read', 'unread'].map(sessionId => [sessionId, { sessionId }]));
  const watcher = new EventEmitter();
  watcher.close = () => {};
  let liveIds = ['unread'];
  let notify;
  const unread = watchDesktopUnread(() => pending, confirmed => {
    for (const entry of confirmed) pending.delete(entry.sessionId);
  }, {
    filename: file, settleMs: 50, interval: 5,
    read: createDesktopUnreadReader(source => {
      assert.equal(source, sqlite);
      return JSON.stringify({ version: 1, unreadByIdentity: { account: { host: liveIds } } });
    }),
    watch(_root, callback) {
      notify = callback;
      return watcher;
    },
  });
  t.after(() => unread.stop());
  await until(() => !pending.has('read'));
  assert.deepEqual([...pending.keys()], ['unread']);
  liveIds = [];
  notify('change', path.basename(sqlite));
  await until(() => pending.size === 0);
});

test('an unavailable SQLite snapshot cannot clear reminders from the older JSON file', async t => {
  const root = fixtures(t);
  const file = path.join(root, '.codex-global-state.json');
  fs.writeFileSync(file, saved({ account: { host: [] } }));
  fs.writeFileSync(path.join(root, '.codex-global-state.sqlite'), '');
  const pending = new Map([['unread', { sessionId: 'unread' }]]);
  const watcher = new EventEmitter();
  watcher.close = () => {};
  const unread = watchDesktopUnread(() => pending, () => pending.clear(), {
    filename: file, interval: 5, settleMs: 20, watch: () => watcher,
    read: createDesktopUnreadReader(() => { throw new Error('Busy'); }),
  });
  t.after(() => unread.stop());
  await until(() => unread.available === false);
  assert.equal(pending.size, 1);
});

test('a vanished SQLite file preserves unread reminders until the database returns', async t => {
  const root = fixtures(t);
  const file = path.join(root, '.codex-global-state.json');
  const sqlite = path.join(root, '.codex-global-state.sqlite');
  fs.writeFileSync(file, saved({ account: { host: [] } }));
  fs.writeFileSync(sqlite, '');

  const pending = new Map([['unread', { sessionId: 'unread' }]]);
  const watcher = new EventEmitter();
  watcher.close = () => {};
  let notify;
  const read = createDesktopUnreadReader(source => {
    fs.statSync(source);
    return JSON.stringify({ version: 1, unreadByIdentity: { account: { host: ['unread'] } } });
  });
  const startWatching = () => watchDesktopUnread(() => pending, () => pending.clear(), {
    filename: file, interval: 5, settleMs: 20, read,
    watch(_root, callback) {
      notify = callback;
      return watcher;
    },
  });
  let unread = startWatching();
  t.after(() => unread.stop());
  await until(() => unread.available === true);
  fs.unlinkSync(sqlite);
  notify('rename', path.basename(sqlite));
  await until(() => unread.available === false || pending.size === 0);
  assert.equal(pending.size, 1);

  unread.stop();
  unread = startWatching();
  await until(() => unread.available === false);
  assert.equal(pending.size, 1);

  fs.writeFileSync(sqlite, '');
  notify('rename', path.basename(sqlite));
  await until(() => unread.available === true);
  assert.equal(pending.size, 1);
});

test('foreground changes preserve unread after a healthy desktop reader becomes unavailable', async t => {
  const monitor = new SessionMonitor();
  let foregroundEntered;
  let desktop;
  let dbBusy = false;
  let unreadIds = ['finished'];
  const dock = createDockController(() => true, {
    monitor, draw: () => Buffer.alloc(0),
    foreground: {
      watch(entered) { foregroundEntered = entered; return () => {}; },
    },
    watchUnread(completions, acknowledge, onSnapshot) {
      const watcher = new EventEmitter();
      watcher.close = () => {};
      desktop = watchDesktopUnread(completions, acknowledge, {
        interval: 5, watch: () => watcher, onSnapshot,
        read() {
          if (dbBusy) throw new Error('Busy');
          return { account: { host: unreadIds } };
        },
      });
      return desktop;
    },
  });
  t.after(() => dock.close());
  const key = { action: ACTION, context: 'private-fixture' };
  dock.action({ ...key, event: 'willAppear' });
  let at = Date.now();
  for (const kind of ['modelStart', 'modelCompleted', 'stop']) {
    dock.event({ kind, sessionId: 'finished', turnId: 'turn', at: ++at });
  }
  await until(() => desktop.available === true);

  // The watcher can be replaced when the N3 profile or visible page changes.
  dbBusy = true;
  dock.action({ ...key, event: 'willDisappear' });
  dock.action({ ...key, event: 'willAppear' });
  await until(() => desktop.available === false);
  foregroundEntered();
  assert.equal(monitor.view().unviewed, 1);

  dbBusy = false;
  foregroundEntered();
  await until(() => desktop.available === true);
  assert.equal(monitor.view().unviewed, 1);
  unreadIds = [];
  desktop.refresh();
  await until(() => monitor.view().unviewed === 0);
});

test('foreground acknowledgement is available when desktop unread state never worked', t => {
  const monitor = new SessionMonitor();
  let foregroundEntered;
  const dock = createDockController(() => true, {
    monitor, draw: () => Buffer.alloc(0),
    foreground: { watch(entered) { foregroundEntered = entered; return () => {}; } },
    watchUnread: () => ({ available: false, stop() {} }),
  });
  t.after(() => dock.close());
  dock.action({ action: ACTION, context: 'private-fixture', event: 'willAppear' });
  let at = Date.now();
  for (const kind of ['modelStart', 'modelCompleted', 'stop']) {
    dock.event({ kind, sessionId: 'finished', turnId: 'turn', at: ++at });
  }
  assert.equal(monitor.view().unviewed, 1);
  foregroundEntered();
  assert.equal(monitor.view().unviewed, 0);
});
