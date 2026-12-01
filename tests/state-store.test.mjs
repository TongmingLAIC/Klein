import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { StateStore } from '../runtime/state-store.mjs';

const root = resolve('output/core-test', new Date().toISOString().replaceAll(':', '-'));
mkdirSync(root, { recursive: true });

test('SQLite commits handoff, checkpoint and state together; rollback leaves no consumed token', () => {
  const store = new StateStore(root);
  try {
    assert.throws(() => new StateStore(root), /RUNTIME_ALREADY_ACTIVE/);
    assert.equal(store.save({ state: 'HUMAN_ACTIVE' }, { expectedVersion: 0 }), 1);
    store.db.exec("CREATE TRIGGER fail_checkpoint BEFORE INSERT ON checkpoints BEGIN SELECT RAISE(ABORT,'disk fault'); END");
    assert.throws(() => store.save({ state: 'RECONCILING' }, { expectedVersion: 1, claim: { id: 'one', version: 1 }, checkpoint: { name: 'one', body: {} } }));
    assert.equal(store.returned('one'), undefined); assert.equal(store.load().state, 'HUMAN_ACTIVE');
    store.db.exec('DROP TRIGGER fail_checkpoint');
    store.save({ state: 'RECONCILING', run: { id: 'run-one' } }, { expectedVersion: 1, claim: { id: 'one', version: 1 }, checkpoint: { name: 'one', body: {} } });
    assert.equal(store.returned('one').status, 'processing');
    assert.deepEqual(store.processingReturns('run-one'), ['one']); assert.deepEqual(store.processingReturns('another-run'), []);
    assert.throws(() => store.save({}, { expectedVersion: 1 }), error => error.code === 'STATE_VERSION_CONFLICT');
    store.save({ state: 'COMPLETED' }, { expectedVersion: 2, returned: { id: 'one', status: 'done', result: { id: 7 } } });
  } finally { store.close(); }
  const reopened = new StateStore(root);
  try { assert.deepEqual(reopened.returned('one').result, { id: 7 }); assert.equal(reopened.load().state, 'COMPLETED'); }
  finally { reopened.close(); }
});
