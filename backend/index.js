require('dotenv').config();
const express  = require('express');
const cors     = require('cors');
const path     = require('path');
const db       = require('./db');
const { sendMessage: waSend, sendChartImage: waSendChart, downloadMedia: waDownload } = require('./whatsapp');
const tg       = require('./telegram');
const { processMessage, clearPending } = require('./handler');
const { transcribeAudio } = require('./parser');
const { mountSmsRoutes } = require('./sms/http');
const { handleSmsCallback, handleSmsTextReply, handleSmsLooseNote, handleSmsDismissal } = require('./sms/telegramNotify');
const { apiAuth, mountAuthRoutes } = require('./auth');
const { seedKeysFromEnv } = require('./auth/keys');
const { mountAgentRoutes } = require('./agent');
const { mountV1 } = require('./v1');
const { mountMcp } = require('./mcp');
const { todayColombo, monthColombo, yearColombo } = require('./time');

const app = express();
app.use(express.json());

// Allow requests from Vercel frontend (and localhost for dev)
const ALLOWED_ORIGINS = [
  'http://localhost:5173',
  'http://localhost:3000',
  process.env.FRONTEND_URL,
].filter(Boolean);

// Exact matches only. The dashboard reaches this API through Vercel's /api
// rewrite, which the browser sees as same-origin, so no wildcard is needed.
function isAllowedOrigin(origin) {
  if (!origin) return true;
  return ALLOWED_ORIGINS.includes(origin);
}

app.use(cors({
  origin: (origin, cb) => cb(null, isAllowedOrigin(origin)),
  credentials: true,
}));

// Keys generated off-server (npm run key:generate) arrive as hashes in API_KEY_SEEDS.
{
  const { added, problems } = seedKeysFromEnv();
  if (added.length) console.log(`[auth] Registered API keys from API_KEY_SEEDS: ${added.join(', ')}`);
  for (const problem of problems) console.warn(`[auth] API_KEY_SEEDS: ${problem}`);
}

// Every /api route needs a session cookie or an API key, except the login routes
// and the SMS routes, which authenticate themselves (see auth/index.js).
app.use('/api', apiAuth);
mountAuthRoutes(app);
mountAgentRoutes(app);
mountV1(app);
mountMcp(app);

const VALID_TYPES = ['income', 'expense', 'investment'];

function thisMonthStr() { return monthColombo(); }

function safeId(param) {
  const id = parseInt(param, 10);
  return Number.isFinite(id) ? id : null;
}

function apiHandler(fn) {
  return async (req, res) => {
    try { await fn(req, res); }
    catch (err) {
      console.error('[API]', err);
      res.status(500).json({ error: 'Internal server error' });
    }
  };
}

// ─── WhatsApp Webhook ─────────────────────────────────────────────────────────

app.get('/webhook', (req, res) => {
  const { 'hub.mode': mode, 'hub.verify_token': token, 'hub.challenge': challenge } = req.query;
  if (mode === 'subscribe' && token === process.env.WHATSAPP_VERIFY_TOKEN) {
    console.log('[WhatsApp] Webhook verified');
    return res.status(200).send(challenge);
  }
  res.sendStatus(403);
});

app.post('/webhook', async (req, res) => {
  res.sendStatus(200); // Meta requires immediate 200

  try {
    const msg = req.body?.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
    if (!msg) return;

    const from = msg.from;
    if (!process.env.MY_WHATSAPP_NUMBER) {
      console.error('[WhatsApp] MY_WHATSAPP_NUMBER not set — ignoring');
      return;
    }
    if (from !== process.env.MY_WHATSAPP_NUMBER) return;

    console.log(`[WhatsApp] Message from ${from}: type=${msg.type}`);

    const waSender = {
      sendText:  (text)  => waSend(from, text),
      sendImage: (buf)   => waSendChart(from, buf),
    };

    if (msg.type === 'image') {
      const media = await waDownload(msg.image.id);
      if (!media) { await waSend(from, 'Could not download the image. Please try again.'); return; }
      await processMessage({ type: 'image', imageBuffer: media.buffer, imageMimeType: media.mimeType, rawText: '[receipt image]', channel: 'whatsapp', chatId: from }, waSender);
    } else if (msg.type === 'text') {
      const text = msg.text.body.trim();
      if (!text) return;
      await processMessage({ type: 'text', text, rawText: text, channel: 'whatsapp', chatId: from }, waSender);
    } else {
      await waSend(from, 'I can only process text messages and receipt images.');
    }
  } catch (err) {
    console.error('[WhatsApp] Webhook error:', err);
    try {
      const from = req.body?.entry?.[0]?.changes?.[0]?.value?.messages?.[0]?.from;
      if (from && from === process.env.MY_WHATSAPP_NUMBER) {
        await waSend(from, 'Something went wrong, try again');
      }
    } catch { /* ignore */ }
  }
});

// ─── Telegram Webhook ─────────────────────────────────────────────────────────

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

app.post('/telegram', async (req, res) => {
  // Validate secret token if set
  const secret = process.env.TELEGRAM_SECRET_TOKEN;
  if (secret && req.headers['x-telegram-bot-api-secret-token'] !== secret) {
    return res.sendStatus(403);
  }

  let answered = false;
  const ack = (status = 200) => {
    if (answered) return;
    answered = true;
    res.sendStatus(status);
  };

  try {
    const update = req.body;
    const callback = update?.callback_query;
    const message = callback ? callback.message : update?.message;

    if (!process.env.MY_TELEGRAM_CHAT_ID) {
      console.error('[Telegram] MY_TELEGRAM_CHAT_ID not set — ignoring all messages');
      ack();
      return;
    }

    const chatId = message?.chat?.id;
    if (!chatId || String(chatId) !== process.env.MY_TELEGRAM_CHAT_ID) {
      ack();
      return;
    }

    if (callback) {
      await handleSmsCallback(callback);
      clearPending('telegram', chatId);
      ack();
      return;
    }

    if (!message) {
      ack();
      return;
    }

    const tgSender = {
      sendText:  (text) => tg.sendMessage(chatId, text),
      sendImage: (buf)  => tg.sendChartImage(chatId, buf),
    };

    let incoming = message;
    if (!incoming.text?.trim() && (incoming.voice || incoming.audio)) {
      console.log(`[Telegram] Message from chat ${chatId}: type=voice`);
      const clip = incoming.voice || incoming.audio;
      const media = await tg.downloadMedia(clip.file_id);
      if (!media) {
        await tg.sendMessage(chatId, 'Could not download that voice message. Try again.');
        ack();
        return;
      }
      const heard = await transcribeAudio(media.buffer, media.filename);
      if (!heard) {
        await tg.sendMessage(chatId, 'Could not make out that voice message. Try again.');
        ack();
        return;
      }
      await tg.sendMessage(chatId, `Heard: ${escapeHtml(heard)}`);
      incoming = { ...incoming, text: heard };
    }

    if (incoming.reply_to_message && incoming.text?.trim()) {
      const smsReply = await handleSmsTextReply(incoming);
      if (smsReply) {
        clearPending('telegram', chatId);
        ack();
        return;
      }
    }

    if (incoming.text) {
      const dismissed = await handleSmsDismissal(incoming);
      if (dismissed) {
        clearPending('telegram', chatId);
        ack();
        return;
      }
      const smsNote = await handleSmsLooseNote(incoming);
      if (smsNote) {
        clearPending('telegram', chatId);
        ack();
        return;
      }
    }

    ack();

    console.log(`[Telegram] Message from chat ${chatId}: type=${incoming.photo ? 'image' : 'text'}`);

    if (incoming.photo) {
      // photos arrive as an array from smallest to largest; pick the last (best quality)
      const fileId = incoming.photo[incoming.photo.length - 1].file_id;
      const media  = await tg.downloadMedia(fileId);
      if (!media) { await tg.sendMessage(chatId, 'Could not download the image. Please try again.'); return; }
      await processMessage({ type: 'image', imageBuffer: media.buffer, imageMimeType: media.mimeType, rawText: '[receipt image]', channel: 'telegram', chatId }, tgSender);
    } else if (incoming.text) {
      const text = incoming.text.trim();
      if (!text) return;
      await processMessage({ type: 'text', text, rawText: text, channel: 'telegram', chatId }, tgSender);
    } else {
      await tg.sendMessage(chatId, 'I can only process text messages, voice notes, and receipt images.');
    }
  } catch (err) {
    console.error('[Telegram] Webhook error:', err);
    ack();
    try {
      const chatId = req.body?.message?.chat?.id || req.body?.callback_query?.message?.chat?.id;
      if (chatId && String(chatId) === process.env.MY_TELEGRAM_CHAT_ID) {
        await tg.sendMessage(chatId, 'Something went wrong, try again');
      }
    } catch { /* ignore */ }
  }
});

// ─── REST API ─────────────────────────────────────────────────────────────────

app.get('/api/transactions', apiHandler((req, res) => {
  const { month, category, type, limit } = req.query;
  const parsedLimit = limit != null ? Math.min(Math.max(parseInt(limit, 10) || 0, 1), 100000) : undefined;
  res.json(db.getTransactions({ month, category, type, limit: parsedLimit }));
}));

app.post('/api/transactions', apiHandler((req, res) => {
  const { amount, type, category, description, date } = req.body;
  const parsedAmount = parseFloat(amount);
  if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) return res.status(400).json({ error: 'A positive amount is required' });
  if (!type || !VALID_TYPES.includes(type)) return res.status(400).json({ error: 'type must be income, expense, or investment' });
  if (!category?.trim()) return res.status(400).json({ error: 'category is required' });
  const txDate = date || todayColombo();
  const tx = db.insertTransaction({ amount: parsedAmount, type, category: category.trim(), description: description || null, date: txDate });
  res.status(201).json(tx);
}));

app.put('/api/transactions/:id', apiHandler((req, res) => {
  const id = safeId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid id' });
  const { amount, type, category, description, date } = req.body;
  if (type && !VALID_TYPES.includes(type)) return res.status(400).json({ error: 'type must be income, expense, or investment' });
  if (amount != null && (!Number.isFinite(parseFloat(amount)) || parseFloat(amount) <= 0)) return res.status(400).json({ error: 'A positive amount is required' });
  const tx = db.updateTransaction(id, { amount: amount ? parseFloat(amount) : undefined, type, category, description, date });
  tx ? res.json(tx) : res.status(404).json({ error: 'Not found' });
}));

app.delete('/api/transactions/:id', apiHandler((req, res) => {
  const id = safeId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid id' });
  const deleted = db.deleteTransaction(id);
  deleted ? res.json(deleted) : res.status(404).json({ error: 'Not found' });
}));

app.post('/api/transactions/bulk-delete', apiHandler((req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'ids array required' });
  const deleted = db.bulkDeleteTransactions(ids.map(id => parseInt(id, 10)).filter(Number.isFinite));
  res.json({ deleted });
}));

app.post('/api/transactions/bulk-recategorize', apiHandler((req, res) => {
  const { ids, category } = req.body;
  if (!Array.isArray(ids) || !ids.length || !category) return res.status(400).json({ error: 'ids and category required' });
  const updated = db.bulkRecategorize(ids.map(id => parseInt(id, 10)).filter(Number.isFinite), category);
  res.json({ updated });
}));

app.get('/api/summary', apiHandler((req, res) => {
  if (req.query.scope === 'overall') {
    return res.json(db.getSummaryOverall());
  }
  if (req.query.scope === 'year') {
    const year = req.query.year || yearColombo();
    return res.json(db.getSummaryByYear(year));
  }
  const month = req.query.month || thisMonthStr();
  res.json(db.getSummaryByMonth(month));
}));

app.get('/api/trends', apiHandler((req, res) => {
  const months = Math.min(parseInt(req.query.months) || 6, 24);
  res.json(db.getMonthlyTrends(months));
}));

app.get('/api/daily', apiHandler((req, res) => {
  const month = req.query.month || thisMonthStr();
  res.json(db.getDailyTotals(month));
}));

app.get('/api/yearly', apiHandler((req, res) => {
  const year = req.query.year || yearColombo();
  res.json(db.getYearlyOverview(year));
}));

// ── Backup / Restore ────────────────────────────────────────────────────────
// GET  /api/backup        → download full JSON backup
// POST /api/restore       → merge JSON backup into current DB (INSERT OR IGNORE)

app.get('/api/backup', apiHandler((_req, res) => {
  const data = db.getFullBackup();
  const filename = `money-tracker-backup-${todayColombo()}.json`;
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.json(data);
}));

app.post('/api/restore', apiHandler((req, res) => {
  const { version, transactions, categories, budgets } = req.body || {};
  if (!transactions && !categories && !budgets) {
    return res.status(400).json({ error: 'Invalid backup format' });
  }
  const result = db.restoreFromBackup({ transactions, categories, budgets });
  res.json({ ok: true, ...result });
}));

// Portfolio
app.get('/api/portfolio', apiHandler((_req, res) => res.json(db.getPortfolioSummary())));

// Categories
app.get('/api/categories', apiHandler((_req, res) => res.json(db.getCategories())));

app.post('/api/categories', apiHandler((req, res) => {
  const { name, icon, color, type, is_return } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'name is required' });
  if (type && !VALID_TYPES.includes(type)) return res.status(400).json({ error: 'type must be income, expense, or investment' });
  try {
    res.status(201).json(db.insertCategory({ name: name.trim(), icon, color, type, is_return: is_return ? 1 : 0 }));
  } catch {
    res.status(409).json({ error: 'Category already exists' });
  }
}));

app.put('/api/categories/:id', apiHandler((req, res) => {
  const id = safeId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid id' });
  if (req.body.type && !VALID_TYPES.includes(req.body.type)) return res.status(400).json({ error: 'type must be income, expense, or investment' });
  const cat = db.updateCategory(id, req.body);
  cat ? res.json(cat) : res.status(404).json({ error: 'Not found' });
}));

app.get('/api/categories/:id/usage', apiHandler((req, res) => {
  const id = safeId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid id' });
  const usage = db.getCategoryUsage(id);
  usage ? res.json(usage) : res.status(404).json({ error: 'Not found' });
}));

app.delete('/api/categories/:id', apiHandler((req, res) => {
  const id = safeId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid id' });
  const result = db.deleteCategory(id);
  if (!result) return res.status(404).json({ error: 'Not found' });
  if (result.blocked) return res.status(409).json({ blocked: true, txCount: result.txCount, budgetCount: result.budgetCount, recentTx: result.recentTx, cat: result.cat });
  res.json(result.cat);
}));

// Budgets
app.get('/api/budgets', apiHandler((req, res) => {
  const month = req.query.month || thisMonthStr();
  res.json(db.getBudgetsWithSpend(month));
}));

app.post('/api/budgets', apiHandler((req, res) => {
  const { category, monthly_limit } = req.body;
  const limit = parseFloat(monthly_limit);
  if (!category || !Number.isFinite(limit) || limit <= 0) {
    return res.status(400).json({ error: 'category and a positive monthly_limit are required' });
  }
  res.status(201).json(db.upsertBudget(category, limit));
}));

app.put('/api/budgets/:id', apiHandler((req, res) => {
  const id = safeId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid id' });
  const limit = parseFloat(req.body.monthly_limit);
  if (!Number.isFinite(limit) || limit <= 0) {
    return res.status(400).json({ error: 'A positive monthly_limit is required' });
  }
  const budget = db.getBudgets().find(b => b.id === id);
  if (!budget) return res.status(404).json({ error: 'Not found' });
  res.json(db.upsertBudget(budget.category, limit));
}));

app.delete('/api/budgets/:id', apiHandler((req, res) => {
  const id = safeId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid id' });
  const deleted = db.deleteBudget(id);
  deleted ? res.json(deleted) : res.status(404).json({ error: 'Not found' });
}));

// Category trends
app.get('/api/category-trends', apiHandler((req, res) => {
  const { category, months } = req.query;
  if (!category) return res.status(400).json({ error: 'category is required' });
  res.json(db.getCategoryTrends(category, Math.min(parseInt(months) || 6, 24)));
}));

// Savings goals
app.get('/api/savings-goals', apiHandler((_req, res) => res.json(db.getSavingsGoals())));

app.post('/api/savings-goals', apiHandler((req, res) => {
  const { name, target, deadline, icon, color } = req.body;
  if (!name?.trim() || !target || parseFloat(target) <= 0) return res.status(400).json({ error: 'name and positive target required' });
  res.status(201).json(db.insertSavingsGoal({ name: name.trim(), target: parseFloat(target), deadline, icon, color }));
}));

app.put('/api/savings-goals/:id', apiHandler((req, res) => {
  const id = safeId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid id' });
  const goal = db.updateSavingsGoal(id, req.body);
  goal ? res.json(goal) : res.status(404).json({ error: 'Not found' });
}));

app.delete('/api/savings-goals/:id', apiHandler((req, res) => {
  const id = safeId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid id' });
  const deleted = db.deleteSavingsGoal(id);
  deleted ? res.json(deleted) : res.status(404).json({ error: 'Not found' });
}));

// ─── SMS ingest (iOS Shortcut) ────────────────────────────────────────────────

mountSmsRoutes(app);

// ─── Health check + Meta-required pages ──────────────────────────────────────

app.get('/health', (_req, res) => {
  const info = db.getDbInfo();
  res.json({
    status: 'ok',
    database: info.dbPath,
    onVolume: info.onVolume,
    volumeMounted: info.volumeMounted,
    persistent: info.persistent,
  });
});

app.get('/privacy', (_req, res) => {
  res.send(`<!DOCTYPE html><html><head><title>Privacy Policy</title>
  <style>body{font-family:sans-serif;max-width:700px;margin:60px auto;padding:0 20px;color:#333}</style>
  </head><body>
  <h1>Privacy Policy</h1>
  <p><strong>Last updated:</strong> ${new Date().toDateString()}</p>
  <p>This is a personal expense tracking tool used solely by its owner. No data is shared with third parties.</p>
  <h2>Data collected</h2>
  <p>Transaction amounts, categories, and descriptions entered by the owner via WhatsApp or Telegram.</p>
  <h2>Data storage</h2>
  <p>All data is stored in a private SQLite database on the owner's server. No personal data of third parties is collected.</p>
  <h2>Contact</h2>
  <p>For questions, contact the app owner directly.</p>
  </body></html>`);
});

app.get('/terms', (_req, res) => {
  res.send(`<!DOCTYPE html><html><head><title>Terms of Service</title>
  <style>body{font-family:sans-serif;max-width:700px;margin:60px auto;padding:0 20px;color:#333}</style>
  </head><body>
  <h1>Terms of Service</h1>
  <p>This is a private personal tool. By using this application you agree it is for personal use only.</p>
  </body></html>`);
});

// ─── Serve frontend (local only — in production Vercel serves the frontend) ───

const FRONTEND_DIST = path.join(__dirname, '../frontend/dist');
const fs = require('fs');
if (fs.existsSync(FRONTEND_DIST)) {
  app.use(express.static(FRONTEND_DIST));
  app.get('*', (_req, res) => {
    const indexPath = path.join(FRONTEND_DIST, 'index.html');
    if (fs.existsSync(indexPath)) return res.sendFile(indexPath);
    res.status(404).send('Frontend not built. Run: npm run build');
  });
} else {
  app.get('/', (_req, res) => res.json({ status: 'ok', message: 'Expense Tracker API running' }));
}

// ─── Start ────────────────────────────────────────────────────────────────────

const PORT = process.env.PORT || 3000;
if (require.main === module) app.listen(PORT, () => {
  require('./sms/heartbeat').startHeartbeat();
  tg.maybeRegisterWebhook().catch((err) => {
    console.warn('[Telegram] webhook register skipped:', err.message);
  });
  const info = db.getDbInfo();
  console.log(`\n🚀  Money Tracker running`);
  console.log(`💾  Database:         ${info.dbPath}`);
  if (info.volumeMounted) {
    console.log(`📀  Volume:           ${info.onVolume ? 'OK — DB on /app/data' : 'MOUNTED but DB path is wrong!'}`);
  }
  console.log(`📊  Dashboard:        http://localhost:${PORT}`);
  console.log(`🔗  WhatsApp webhook: http://localhost:${PORT}/webhook`);
  console.log(`📱  Telegram webhook: http://localhost:${PORT}/telegram`);
  console.log(`💬  SMS ingest:       http://localhost:${PORT}/api/sms-ingest`);
  console.log(`🔌  MCP:              http://localhost:${PORT}/mcp`);
  console.log(`📦  Backup:           GET ${PORT}/api/backup`);
  console.log(`🔐  Dashboard login:  ${process.env.DASHBOARD_PASSWORD ? 'enabled' : 'NOT CONFIGURED (set DASHBOARD_PASSWORD, or the dashboard cannot sign in)'}`);
  console.log(`🔔  Notify channel:   ${require('./notify').channel()}\n`);
});

module.exports = { app };
