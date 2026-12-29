// Streamable HTTP MCP endpoint at POST /mcp.
// Same API keys as the REST API (Authorization: Bearer stk_… or X-API-Key).
// Agent and full scopes can call tools, including soft-delete and restore.

const crypto = require('crypto');
const { authenticate } = require('./auth');
const capture = require('./ledger/capture');
const db = require('./db');

const PROTOCOL = '2025-03-26';
const SUPPORTED = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
const SERVER_INFO = { name: 'expense-tracker', version: '1.4.0' };

const TOOLS = [
  {
    name: 'list_transactions',
    description: 'Search transactions by Colombo date range, merchant, amount, category, type, and status. Soft-deleted rows are omitted unless include_deleted is true or status is deleted.',
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Inclusive YYYY-MM-DD' },
        to: { type: 'string', description: 'Inclusive YYYY-MM-DD' },
        month: { type: 'string', description: 'YYYY-MM' },
        q: { type: 'string' },
        merchant: { type: 'string' },
        category: { type: 'string' },
        amount: { type: 'number' },
        type: { type: 'string', enum: ['expense', 'income', 'investment', 'transfer'] },
        status: { type: 'string', description: 'posted, refunded, voided, or deleted' },
        include_deleted: { type: 'boolean', default: false },
        limit: { type: 'integer', default: 200 },
      },
    },
  },
  {
    name: 'get_transaction',
    description: 'Fetch one transaction by id, including a soft-deleted row.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'integer' },
      },
    },
  },
  {
    name: 'add_expense',
    description: 'Capture an expense (exact date+amount match, or insert).',
    inputSchema: {
      type: 'object',
      required: ['date', 'amount'],
      properties: {
        date: { type: 'string', description: 'YYYY-MM-DD Asia/Colombo' },
        amount: { type: 'number' },
        merchant: { type: 'string' },
        description: { type: 'string' },
        category: { type: 'string' },
        note: { type: 'string' },
        reason: { type: 'string' },
        dry_run: { type: 'boolean' },
        idempotency_key: { type: 'string' },
      },
    },
  },
  {
    name: 'add_income',
    description: 'Capture an income (exact date+amount match, or insert).',
    inputSchema: {
      type: 'object',
      required: ['date', 'amount'],
      properties: {
        date: { type: 'string', description: 'YYYY-MM-DD Asia/Colombo' },
        amount: { type: 'number' },
        merchant: { type: 'string' },
        description: { type: 'string' },
        category: { type: 'string' },
        note: { type: 'string' },
        reason: { type: 'string' },
        dry_run: { type: 'boolean' },
        idempotency_key: { type: 'string' },
      },
    },
  },
  {
    name: 'edit_transaction',
    description: 'Correct accounting fields on one transaction. expected.date and expected.amount default to the current row.',
    inputSchema: {
      type: 'object',
      required: ['transaction_id', 'set'],
      properties: {
        transaction_id: { type: 'integer' },
        expected: {
          type: 'object',
          properties: {
            date: { type: 'string' },
            amount: { type: 'number' },
            type: { type: 'string' },
            category: { type: 'string' },
          },
        },
        set: {
          type: 'object',
          properties: {
            date: { type: 'string' },
            amount: { type: 'number' },
            type: { type: 'string' },
            category: { type: 'string' },
            description: { type: 'string' },
            note: { type: 'string' },
            merchant: { type: 'string' },
          },
        },
        reason: { type: 'string' },
        dry_run: { type: 'boolean' },
        idempotency_key: { type: 'string' },
      },
    },
  },
  {
    name: 'delete_transaction',
    description: 'Soft-delete a transaction (deleted_at + optional reason). Totals and lists omit it. This is not an SMS void.',
    inputSchema: {
      type: 'object',
      required: ['transaction_id'],
      properties: {
        transaction_id: { type: 'integer' },
        deleted_reason: { type: 'string' },
        reason: { type: 'string' },
        dry_run: { type: 'boolean' },
        idempotency_key: { type: 'string' },
      },
    },
  },
  {
    name: 'restore_transaction',
    description: 'Undo a soft-delete so the row counts again.',
    inputSchema: {
      type: 'object',
      required: ['transaction_id'],
      properties: {
        transaction_id: { type: 'integer' },
        reason: { type: 'string' },
        dry_run: { type: 'boolean' },
        idempotency_key: { type: 'string' },
      },
    },
  },
  {
    name: 'list_categories',
    description: 'List expense, income, and investment categories.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'create_category',
    description: 'Create a category if it does not already exist.',
    inputSchema: {
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string' },
        type: { type: 'string', enum: ['expense', 'income', 'investment'] },
        icon: { type: 'string' },
        color: { type: 'string' },
        reason: { type: 'string' },
        dry_run: { type: 'boolean' },
        idempotency_key: { type: 'string' },
      },
    },
  },
];

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id, error };
}

function toolOk(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return { content: [{ type: 'text', text }], structuredContent: typeof value === 'object' ? value : undefined };
}

function toolErr(err) {
  const body = {
    ok: false,
    error: err.message || String(err),
    code: err.code || undefined,
    current: err.current || undefined,
    mismatches: err.mismatches || undefined,
  };
  return {
    content: [{ type: 'text', text: JSON.stringify(body, null, 2) }],
    structuredContent: body,
    isError: true,
  };
}

function pick(args, keys) {
  const out = {};
  for (const key of keys) {
    if (args[key] !== undefined) out[key] = args[key];
  }
  return out;
}

function writeReason(args, fallback) {
  const text = String(args.reason || '').trim();
  return text || fallback;
}

function callTool(name, args, auth) {
  const a = args && typeof args === 'object' ? args : {};
  if (name === 'list_transactions') {
    return toolOk(capture.searchTransactions(a));
  }
  if (name === 'get_transaction') {
    return toolOk(capture.getPublicById(a.id ?? a.transaction_id));
  }
  if (name === 'list_categories') {
    return toolOk({ ok: true, categories: db.getCategories() });
  }
  if (name === 'add_expense') {
    return toolOk(capture.dispatchAction({
      type: 'capture_expense',
      reason: writeReason(a, 'mcp add_expense'),
      payload: pick(a, ['date', 'amount', 'merchant', 'description', 'category', 'note', 'currency', 'client_key', 'account_masked', 'dry_run']),
      idempotency_key: a.idempotency_key,
      dry_run: a.dry_run,
      auth,
    }));
  }
  if (name === 'add_income') {
    return toolOk(capture.dispatchAction({
      type: 'capture_income',
      reason: writeReason(a, 'mcp add_income'),
      payload: pick(a, ['date', 'amount', 'merchant', 'description', 'category', 'note', 'currency', 'client_key', 'account_masked', 'dry_run']),
      idempotency_key: a.idempotency_key,
      dry_run: a.dry_run,
      auth,
    }));
  }
  if (name === 'edit_transaction') {
    const id = parseInt(a.transaction_id ?? a.id, 10);
    const row = Number.isFinite(id) ? db.getTransactionById(id) : null;
    const expected = a.expected && typeof a.expected === 'object'
      ? a.expected
      : (row ? { date: row.date, amount: row.amount } : a.expected);
    return toolOk(capture.dispatchAction({
      type: 'correct_transaction',
      reason: writeReason(a, 'mcp edit_transaction'),
      payload: { transaction_id: id, expected, set: a.set || a.patch },
      idempotency_key: a.idempotency_key,
      dry_run: a.dry_run,
      auth,
    }));
  }
  if (name === 'delete_transaction') {
    return toolOk(capture.dispatchAction({
      type: 'delete_transaction',
      reason: writeReason(a, 'mcp delete_transaction'),
      payload: {
        transaction_id: a.transaction_id ?? a.id,
        deleted_reason: a.deleted_reason || a.reason || null,
      },
      idempotency_key: a.idempotency_key,
      dry_run: a.dry_run,
      auth,
    }));
  }
  if (name === 'restore_transaction') {
    return toolOk(capture.dispatchAction({
      type: 'restore_transaction',
      reason: writeReason(a, 'mcp restore_transaction'),
      payload: { transaction_id: a.transaction_id ?? a.id },
      idempotency_key: a.idempotency_key,
      dry_run: a.dry_run,
      auth,
    }));
  }
  if (name === 'create_category') {
    return toolOk(capture.dispatchAction({
      type: 'ensure_category',
      reason: writeReason(a, 'mcp create_category'),
      payload: pick(a, ['name', 'type', 'icon', 'color']),
      idempotency_key: a.idempotency_key,
      dry_run: a.dry_run,
      auth,
    }));
  }
  const err = new Error(`Unknown tool: ${name}`);
  err.code = 'unknown_tool';
  throw err;
}

function handleMessage(msg, auth) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
    return rpcError(msg?.id ?? null, -32600, 'Invalid Request');
  }
  const { id, method, params } = msg;
  const isNotification = id === undefined;

  if (method === 'initialize') {
    const requested = String(params?.protocolVersion || PROTOCOL);
    const protocolVersion = SUPPORTED.has(requested) ? requested : PROTOCOL;
    const result = {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: SERVER_INFO,
      instructions: [
        'Personal LKR expense tracker. Dates are Asia/Colombo.',
        'Writes go through the same Ledger actions as POST /api/v1/agent/actions.',
        'delete_transaction is a soft-delete; restore_transaction undoes it.',
        'Do not delete real rows unless the user asked. Prefer dry_run first.',
      ].join(' '),
    };
    return isNotification ? null : rpcResult(id, result);
  }

  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    return null;
  }

  if (method === 'ping') {
    return isNotification ? null : rpcResult(id, {});
  }

  if (method === 'tools/list') {
    return isNotification ? null : rpcResult(id, { tools: TOOLS });
  }

  if (method === 'tools/call') {
    const name = params?.name;
    const args = params?.arguments || {};
    if (!name) return rpcError(id, -32602, 'Missing tool name');
    if (!TOOLS.some((tool) => tool.name === name)) {
      return rpcError(id, -32602, `Unknown tool: ${name}`);
    }
    try {
      const result = callTool(name, args, auth);
      return isNotification ? null : rpcResult(id, result);
    } catch (err) {
      if (err.status && err.status < 500) {
        return isNotification ? null : rpcResult(id, toolErr(err));
      }
      if (err.code === 'unknown_tool') return rpcError(id, -32602, err.message);
      throw err;
    }
  }

  if (isNotification) return null;
  return rpcError(id, -32601, `Method not found: ${method}`);
}

function sendRpc(req, res, payload) {
  const accept = String(req.get('accept') || '');
  const preferSse = accept.includes('text/event-stream') && !accept.includes('application/json');
  res.setHeader('MCP-Protocol-Version', PROTOCOL);
  if (!res.getHeader('Mcp-Session-Id')) {
    res.setHeader('Mcp-Session-Id', req.get('mcp-session-id') || crypto.randomUUID());
  }
  if (preferSse) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
    return res.end();
  }
  return res.json(payload);
}

function mcpAuth(req, res, next) {
  const who = authenticate(req);
  if (!who || who.invalid) return res.status(401).json({ error: 'Unauthorized' });
  if (who.scope !== 'full' && who.scope !== 'agent') {
    return res.status(403).json({ error: 'Forbidden', code: 'insufficient_scope' });
  }
  req.auth = who;
  next();
}

function mountMcp(app) {
  app.get('/mcp', mcpAuth, (req, res) => {
    res.set('Allow', 'POST');
    res.status(405).json({
      error: 'Method Not Allowed',
      message: 'POST JSON-RPC to this URL (Streamable HTTP). Send Authorization: Bearer <api key>.',
    });
  });

  app.post('/mcp', mcpAuth, (req, res) => {
    const body = req.body;
    try {
      if (Array.isArray(body)) {
        const replies = body.map((msg) => handleMessage(msg, req.auth)).filter((msg) => msg != null);
        if (!replies.length) return res.status(202).end();
        return sendRpc(req, res, replies);
      }
      const reply = handleMessage(body, req.auth);
      if (reply == null) return res.status(202).end();
      return sendRpc(req, res, reply);
    } catch (err) {
      console.error('[mcp]', err);
      const id = body && !Array.isArray(body) ? body.id : null;
      return sendRpc(req, res, rpcError(id ?? null, -32603, err.message || 'Internal error'));
    }
  });
}

module.exports = { mountMcp, TOOLS, PROTOCOL };
