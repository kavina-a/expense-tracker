require('./env')('soft-delete');

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const db = require('../db');
const { app } = require('../index');
const { createKey } = require('../auth/keys');
const capture = require('../ledger/capture');

let server;
let base;

before(async () => {
  server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => new Promise((resolve) => server.close(() => { db.closeDb(); resolve(); })));

const bearer = (key) => ({ authorization: `Bearer ${key}` });

function call(path, { method = 'GET', headers = {}, body } = {}) {
  const init = { method, headers: { 'content-type': 'application/json', ...headers } };
  if (body !== undefined) init.body = JSON.stringify(body);
  return fetch(`${base}${path}`, init);
}

function insertFictional({ amount = 12.34, date = '2026-12-02', merchant = 'NORTHWIND CAFE' } = {}) {
  return db.insertTransaction({
    amount,
    type: 'expense',
    category: 'Other',
    description: 'Fictional Northwind pastry',
    date,
    merchant,
    source: 'ledger',
    status: 'posted',
  });
}

describe('soft-delete transactions', () => {
  it('dry_run does not set deleted_at', () => {
    const row = insertFictional({ amount: 3.21, merchant: 'CONTOSO BAKERY' });
    const preview = capture.dispatchAction({
      type: 'delete_transaction',
      reason: 'preview a fictional pastry',
      payload: { transaction_id: row.id, deleted_reason: 'duplicate' },
      dry_run: true,
      auth: { kind: 'key', scope: 'agent', key: { id: 0 } },
    });
    assert.equal(preview.dry_run, true);
    assert.equal(preview.result.action, 'deleted');
    const still = db.getTransactionById(row.id);
    assert.equal(still.deleted_at, null);
  });

  it('soft-deletes, hides from lists and totals, restores, and logs both actions', () => {
    const row = insertFictional({ amount: 44.44, date: '2026-12-03', merchant: 'WIDGECO MART' });
    db.upsertBudget('Other', 1000);
    const beforeSummary = db.getSummaryByMonth('2026-12');
    const spentBefore = beforeSummary.totalSpent;

    const deleted = capture.dispatchAction({
      type: 'delete_transaction',
      reason: 'user asked to drop a fictional Widgeco row',
      payload: { transaction_id: row.id, deleted_reason: 'entered twice' },
      idempotency_key: `soft-delete-test-${row.id}`,
      auth: { kind: 'key', scope: 'agent', key: { id: 0 } },
    });
    assert.equal(deleted.replayed, false);
    assert.equal(deleted.type, 'delete_transaction');
    assert.equal(deleted.result.action, 'deleted');
    assert.ok(deleted.result.transaction.deleted_at);
    assert.equal(deleted.result.transaction.deleted_reason, 'entered twice');

    const replay = capture.dispatchAction({
      type: 'delete_transaction',
      reason: 'user asked to drop a fictional Widgeco row',
      payload: { transaction_id: row.id, deleted_reason: 'entered twice' },
      idempotency_key: `soft-delete-test-${row.id}`,
      auth: { kind: 'key', scope: 'agent', key: { id: 0 } },
    });
    assert.equal(replay.replayed, true);

    const listed = db.getTransactions({ month: '2026-12' });
    assert.equal(listed.some((tx) => tx.id === row.id), false);

    const searched = capture.searchTransactions({ month: '2026-12', merchant: 'WIDGECO' });
    assert.equal(searched.transactions.some((tx) => tx.id === row.id), false);

    const afterSummary = db.getSummaryByMonth('2026-12');
    assert.ok(afterSummary.totalSpent <= spentBefore - 44.44 + 0.001);

    const budgets = db.getBudgetsWithSpend('2026-12');
    const other = budgets.find((b) => b.category === 'Other');
    assert.ok(other);
    assert.ok(other.spent < spentBefore);

    const byId = capture.getPublicById(row.id);
    assert.equal(byId.transaction.deleted, true);

    const restored = capture.dispatchAction({
      type: 'restore_transaction',
      reason: 'undo the fictional Widgeco delete',
      payload: { transaction_id: row.id },
      idempotency_key: `soft-restore-test-${row.id}`,
      auth: { kind: 'key', scope: 'agent', key: { id: 0 } },
    });
    assert.equal(restored.result.action, 'restored');
    assert.equal(restored.result.transaction.deleted, false);
    assert.equal(db.getTransactionById(row.id).deleted_at, null);

    const listedAgain = db.getTransactions({ month: '2026-12' });
    assert.equal(listedAgain.some((tx) => tx.id === row.id), true);

    const log = capture.listActions({ limit: 20 });
    const types = log.filter((rowLog) => [deleted.action_id, restored.action_id].includes(rowLog.id)).map((r) => r.type);
    assert.ok(types.includes('delete_transaction'));
    assert.ok(types.includes('restore_transaction'));
  });

  it('lets an agent key soft-delete and restore through v1 REST', async () => {
    const { key } = createKey({ name: 'soft-delete-agent', scope: 'agent' });
    const row = insertFictional({ amount: 7.77, date: '2026-12-04', merchant: 'INITECH LUNCH' });

    const del = await call(`/api/v1/transactions/${row.id}`, {
      method: 'DELETE',
      headers: bearer(key),
      body: { reason: 'fictional Initech duplicate', deleted_reason: 'duplicate' },
    });
    assert.equal(del.status, 200);
    const delBody = await del.json();
    assert.equal(delBody.type, 'delete_transaction');
    assert.equal(delBody.result.transaction.deleted, true);

    const hidden = await call('/api/v1/transactions?month=2026-12&merchant=INITECH', { headers: bearer(key) });
    assert.equal(hidden.status, 200);
    assert.equal((await hidden.json()).transactions.some((tx) => tx.id === row.id), false);

    const restore = await call(`/api/v1/transactions/${row.id}/restore`, {
      method: 'POST',
      headers: bearer(key),
      body: { reason: 'undo fictional Initech delete' },
    });
    assert.equal(restore.status, 200);
    const restoreBody = await restore.json();
    assert.equal(restoreBody.type, 'restore_transaction');
    assert.equal(restoreBody.result.transaction.deleted, false);
  });

  it('keeps dashboard DELETE closed to agent keys', async () => {
    const { key } = createKey({ name: 'soft-delete-dash', scope: 'agent' });
    const row = insertFictional({ amount: 1.11, merchant: 'STARK INDUSTRIES SNACK' });
    const del = await call(`/api/transactions/${row.id}`, { method: 'DELETE', headers: bearer(key) });
    assert.equal(del.status, 403);
    assert.equal(db.getTransactionById(row.id).deleted_at, null);
  });
});
