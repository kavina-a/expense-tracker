require('./env')('mcp');

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const db = require('../db');
const { app } = require('../index');
const { createKey } = require('../auth/keys');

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

function rpc(method, params, id = 1) {
  return { jsonrpc: '2.0', id, method, params };
}

async function mcp(key, body, { method = 'POST' } = {}) {
  const init = {
    method,
    headers: { 'content-type': 'application/json', ...bearer(key) },
  };
  if (method !== 'GET') init.body = JSON.stringify(body);
  return fetch(`${base}/mcp`, init);
}

describe('MCP streamable HTTP', () => {
  it('requires an API key and rejects ingest keys', async () => {
    const none = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(rpc('tools/list')),
    });
    assert.equal(none.status, 401);

    const { key: ingest } = createKey({ name: 'mcp-ingest', scope: 'ingest' });
    const denied = await mcp(ingest, rpc('tools/list'));
    assert.equal(denied.status, 403);
  });

  it('answers initialize and tools/list over POST /mcp', async () => {
    const { key } = createKey({ name: 'mcp-agent', scope: 'agent' });
    const init = await mcp(key, rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '0' } }));
    assert.equal(init.status, 200);
    const initBody = await init.json();
    assert.equal(initBody.result.serverInfo.name, 'expense-tracker');
    assert.ok(initBody.result.capabilities.tools);

    const listed = await mcp(key, rpc('tools/list', {}, 2));
    assert.equal(listed.status, 200);
    const tools = (await listed.json()).result.tools.map((t) => t.name);
    for (const name of [
      'list_transactions',
      'get_transaction',
      'add_expense',
      'add_income',
      'edit_transaction',
      'delete_transaction',
      'restore_transaction',
      'list_categories',
      'create_category',
    ]) {
      assert.ok(tools.includes(name), `missing ${name}`);
    }
  });

  it('lists categories and can dry-run an expense without writing', async () => {
    const { key } = createKey({ name: 'mcp-write', scope: 'agent' });
    const cats = await mcp(key, rpc('tools/call', { name: 'list_categories', arguments: {} }));
    assert.equal(cats.status, 200);
    const catBody = JSON.parse((await cats.json()).result.content[0].text);
    assert.ok(Array.isArray(catBody.categories));

    const preview = await mcp(key, rpc('tools/call', {
      name: 'add_expense',
      arguments: {
        date: '2026-12-05',
        amount: 9.99,
        merchant: 'HOGWARTS SUPPLY',
        category: 'Other',
        reason: 'fictional preview',
        dry_run: true,
      },
    }));
    assert.equal(preview.status, 200);
    const previewBody = JSON.parse((await preview.json()).result.content[0].text);
    assert.equal(previewBody.dry_run, true);
    const hits = db.getTransactions({ month: '2026-12' }).filter((tx) => tx.merchant === 'HOGWARTS SUPPLY');
    assert.equal(hits.length, 0);
  });

  it('soft-deletes and restores a fictional row through tools/call', async () => {
    const { key } = createKey({ name: 'mcp-delete', scope: 'agent' });
    const row = db.insertTransaction({
      amount: 5.55,
      type: 'expense',
      category: 'Other',
      description: 'Fictional Umbrella Corp coffee',
      date: '2026-12-06',
      merchant: 'UMBRELLA CORP CAFE',
      source: 'ledger',
      status: 'posted',
    });

    const del = await mcp(key, rpc('tools/call', {
      name: 'delete_transaction',
      arguments: {
        transaction_id: row.id,
        deleted_reason: 'entered twice',
        reason: 'fictional Umbrella duplicate',
      },
    }));
    assert.equal(del.status, 200);
    const delBody = JSON.parse((await del.json()).result.content[0].text);
    assert.equal(delBody.result.transaction.deleted, true);
    assert.equal(db.getTransactions({ month: '2026-12' }).some((tx) => tx.id === row.id), false);

    const restore = await mcp(key, rpc('tools/call', {
      name: 'restore_transaction',
      arguments: { transaction_id: row.id, reason: 'undo fictional Umbrella delete' },
    }, 3));
    assert.equal(restore.status, 200);
    const restoreBody = JSON.parse((await restore.json()).result.content[0].text);
    assert.equal(restoreBody.result.transaction.deleted, false);
  });

  it('rejects GET /mcp', async () => {
    const { key } = createKey({ name: 'mcp-get', scope: 'agent' });
    const res = await mcp(key, undefined, { method: 'GET' });
    assert.equal(res.status, 405);
  });
});
