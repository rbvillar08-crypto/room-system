require('dotenv').config();
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const helmet = require('helmet');
const jwt = require('jsonwebtoken');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');
const { pool } = require('./db');
const handlers = require('./handlers');
const { cookieOpts } = handlers;

if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) { console.error('JWT_SECRET is missing or too short (use 32+ characters).'); process.exit(1); }

const app = express();
app.set('trust proxy', Number(process.env.TRUST_PROXY || 1));
app.disable('x-powered-by');
// When this server also serves the page (local testing), the page's inline script needs the CSP relaxed.
// In production the page is served by Vercel, which sends its own security headers (see vercel.json).
app.use(helmet(process.env.SERVE_STATIC === 'true' ? { contentSecurityPolicy: false } : {}));
app.use(express.json({ limit: '50kb' }));
app.use(cookieParser());

const limit = (windowMs, max) => rateLimit({ windowMs, limit: max, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many attempts. Please try again later.' } });
app.get('/api/health', (req, res) => res.json({ ok: true }));
app.use('/api', limit(15 * 60 * 1000, 600));
app.use('/api/rpc/login', limit(15 * 60 * 1000, 10));            // slows down password guessing
['signUp', 'verifyEmail', 'resendCode', 'forgotPassword', 'resetPassword'].forEach(f => app.use('/api/rpc/' + f, limit(15 * 60 * 1000, 20)));
app.use('/api/rpc/submitRequest', limit(60 * 60 * 1000, 30));    // slows down spam requests

// Only your own website may send changes (blocks other sites from posting to the API)
const allowed = (process.env.ALLOWED_ORIGIN || '').split(',').map(s => s.trim()).filter(Boolean);
app.use('/api', (req, res, next) => {
  const o = req.get('origin');
  if (req.method !== 'GET' && allowed.length && o && !allowed.includes(o)) return res.status(403).json({ error: 'Forbidden.' });
  next();
});

// Who is calling? Signed-in administrators and requesters carry a signed login cookie.
// The account is looked up again on EVERY request, so a removed account stops working immediately.
app.use('/api', async (req, res, next) => {
  try {
    req.admin = null; req.user = null;
    const read = name => { try { return jwt.verify(req.cookies[name], process.env.JWT_SECRET); } catch (e) { return null; } };
    if (req.cookies.adm) {
      const p = read('adm');
      if (p && p.id) req.admin = (await pool.query('SELECT id, email FROM admins WHERE id=$1', [p.id])).rows[0] || null;
    }
    if (!req.admin && req.cookies.usr) {
      const p = read('usr');
      if (p && p.uid) req.user = (await pool.query('SELECT id, email, name, department FROM users WHERE id=$1 AND verified=true', [p.uid])).rows[0] || null;
      if (!req.user) res.clearCookie('usr', cookieOpts);
    }
    next();
  } catch (e) { next(e); }
});

// One endpoint for every action: POST /api/rpc/<name> with { "args": [...] }. Add a function in handlers.js to add a feature.
app.post('/api/rpc/:fn', async (req, res) => {
  const fn = req.params.fn;
  if (!Object.prototype.hasOwnProperty.call(handlers, fn) || fn === 'cookieOpts') return res.status(404).json({ error: 'Unknown action.' });
  const args = Array.isArray(req.body && req.body.args) ? req.body.args : [];
  try {
    res.json({ result: await handlers[fn]({ admin: req.admin, user: req.user, res }, args) });
  } catch (e) {
    if (e.status) return res.status(e.status).json({ error: e.message, tag: e.tag });
    console.error(e);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

if (process.env.SERVE_STATIC === 'true') app.use(express.static(path.join(__dirname, '../../public')));
app.use((err, req, res, next) => { console.error(err); res.status(500).json({ error: 'Something went wrong. Please try again.' }); });

const port = process.env.PORT || 3001;
app.listen(port, () => console.log('Room system API listening on ' + port));
