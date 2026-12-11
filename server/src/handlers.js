const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { pool, tx } = require('./db');
const Rules = require('./rules');
const { sendDecisionEmail, sendCodeEmail, smtpReady } = require('./mail');

const TZ = 'Asia/Manila';
const FLOORS = ['G', '2', '3', '4', '5', '6'];
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/, TIME_RE = /^\d{2}:\d{2}$/;
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10);
const cookieOpts = { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path: '/' };

const fail = (m, s = 400, tag) => { const e = new Error(m); e.status = s; if (tag) e.tag = tag; throw e; };
const clean = (s, n) => String(s == null ? '' : s).trim().slice(0, n);
const todayIso = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
const nowMin = () => { const p = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date()).split(':'); return (+p[0] % 24) * 60 + +p[1]; };
const fdate = d => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
const t12 = t => { const [h, m] = String(t).split(':').map(Number); return ((h + 11) % 12 + 1) + ':' + String(m).padStart(2, '0') + (h < 12 ? ' AM' : ' PM'); };

/* ---------- accounts: settings, codes, cookies ---------- */
const domains = () => (process.env.ALLOWED_EMAIL_DOMAINS || '').split(',').map(s => s.trim().toLowerCase().replace(/^@/, '')).filter(Boolean);
const needVerify = () => process.env.REQUIRE_EMAIL_VERIFICATION === 'true' || (process.env.REQUIRE_EMAIL_VERIFICATION !== 'false' && smtpReady());
const codeHash = (email, code) => crypto.createHash('sha256').update(email + ':' + code + ':' + process.env.JWT_SECRET).digest('hex');
const checkPassword = p => { if (typeof p !== 'string' || p.length < 8 || p.length > 200 || !/[A-Za-z]/.test(p) || !/\d/.test(p)) fail('Use a password with at least 8 characters, including letters and numbers.'); };
const checkDomain = email => { const d = domains(); if (d.length && !d.includes(email.split('@')[1])) fail('Please use your school email address (' + d.map(x => '@' + x).join(' or ') + ').'); };
const signIn = (ctx, kind, id) => {
  ctx.res.clearCookie(kind === 'admin' ? 'usr' : 'adm', cookieOpts);
  ctx.res.cookie(kind === 'admin' ? 'adm' : 'usr', jwt.sign({ [kind === 'admin' ? 'id' : 'uid']: id }, process.env.JWT_SECRET, { expiresIn: kind === 'admin' ? '8h' : '24h' }),
    { ...cookieOpts, maxAge: (kind === 'admin' ? 8 : 24) * 3600 * 1000 });
};
async function issueCode(u, purpose) {
  const code = String(crypto.randomInt(100000, 1000000));
  await pool.query(`UPDATE users SET code_hash=$2, code_purpose=$3, code_expires=now()+interval '15 minutes', code_tries=0, code_sent_at=now() WHERE id=$1`, [u.id, codeHash(u.email, code), purpose]);
  if (!(await sendCodeEmail(u.email, u.name, code, purpose))) fail('We could not send the email right now. Please try again later or contact the administrator.', 502);
}
async function codeOk(u, code, purpose) {
  if (!u || u.code_purpose !== purpose || !u.code_hash || !u.code_expires || new Date(u.code_expires) < new Date() || u.code_tries >= 5) return false;
  await pool.query('UPDATE users SET code_tries = code_tries + 1 WHERE id=$1', [u.id]);
  const a = Buffer.from(codeHash(u.email, clean(code, 10))), b = Buffer.from(u.code_hash);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const clearCode = id => pool.query('UPDATE users SET code_hash=NULL, code_purpose=NULL, code_expires=NULL, code_tries=0 WHERE id=$1', [id]);
const recentlySent = (u, purpose) => u.code_purpose === purpose && u.code_sent_at && Date.now() - new Date(u.code_sent_at) < 60 * 1000;
const findUser = async email => (await pool.query('SELECT * FROM users WHERE email=$1', [clean(email, 80).toLowerCase()])).rows[0];

/* ---------- bookings ---------- */
// Other people's requests are shown only as "taken time" (no names, purposes or emails).
const toBooking = (r, ctx) => {
  const own = !!ctx.user && r.owner === 'u' + ctx.user.id, full = !!ctx.admin || own;
  const b = { id: r.id, room: r.room_id, date: r.date_from, dateTo: r.date_to, days: r.days, start: r.days[0].start, end: r.days[0].end,
    status: r.status, mine: own, who: '', contact: '', dept: '', pax: 0, why: '', cc: [] };
  if (full) Object.assign(b, { who: r.who, contact: r.contact, dept: r.dept, pax: r.pax, why: r.why, cc: r.cc, created: +new Date(r.created_at),
    decided: r.decided_at ? +new Date(r.decided_at) : undefined, reason: r.reason || undefined, emailed: r.emailed_at ? +new Date(r.emailed_at) : undefined });
  return b;
};
const setStatus = async (c, id, status) => {
  await c.query('UPDATE requests SET status=$2 WHERE id=$1', [id, status]);
  await c.query('UPDATE request_days SET active=$2 WHERE request_id=$1', [id, status === 'pending' || status === 'approved']);
};
const liveBetween = async (room, from, to) => (await pool.query(
  `SELECT id, room_id, date_from, date_to, days, status FROM requests
   WHERE room_id=$1 AND status IN ('pending','approved') AND date_to>=$2 AND date_from<=$3`, [room, from, to]))
  .rows.map(r => ({ id: r.id, room: r.room_id, date: r.date_from, dateTo: r.date_to, days: r.days, status: r.status }));

/* A = administrators only, U = signed-in requesters only, P = public. Every handler receives (ctx, args). */
const A = f => async (ctx, args) => { if (!ctx.admin) fail('Please sign in as an administrator.', 401); return f(ctx, ...args); };
const U = f => async (ctx, args) => { if (!ctx.user) fail('Please sign in first.', 401); return f(ctx, ...args); };
const P = f => async (ctx, args) => f(ctx, ...args);

const handlers = {
  /* ---------- accounts ---------- */
  signUp: P(async (ctx, name, email, password, department) => {
    name = clean(name, 60); email = clean(email, 80).toLowerCase(); department = clean(department, 60);
    if (name.length < 2) fail('Enter your full name.');
    if (!EMAIL.test(email)) fail('Enter a valid email address.');
    checkDomain(email); checkPassword(password);
    const depts = (await pool.query('SELECT name FROM departments')).rows.map(r => r.name);
    if (depts.length && !depts.includes(department)) fail('Choose your department from the list.');
    if ((await pool.query('SELECT 1 FROM admins WHERE email=$1', [email])).rowCount) fail('An account with this email already exists. Please sign in.', 409);
    const ex = await findUser(email);
    if (ex && ex.verified) fail('An account with this email already exists. Please sign in.', 409);
    const hash = await bcrypt.hash(password, 12), verify = needVerify();
    let u;
    if (ex) u = (await pool.query('UPDATE users SET name=$2, department=$3, password_hash=$4, verified=$5 WHERE id=$1 RETURNING *', [ex.id, name, department, hash, !verify])).rows[0];
    else u = (await pool.query('INSERT INTO users (email, name, department, password_hash, verified) VALUES ($1,$2,$3,$4,$5) RETURNING *', [email, name, department, hash, !verify])).rows[0];
    if (verify) { await issueCode(u, 'verify'); return { needsVerification: true }; }
    signIn(ctx, 'user', u.id);
    return { role: 'user' };
  }),
  verifyEmail: P(async (ctx, email, code) => {
    const u = await findUser(email);
    if (!(await codeOk(u, code, 'verify'))) fail('That code is not correct or has expired. Check the code or ask for a new one.', 400);
    await pool.query('UPDATE users SET verified=true, last_login=now() WHERE id=$1', [u.id]); await clearCode(u.id);
    signIn(ctx, 'user', u.id);
    return { role: 'user' };
  }),
  resendCode: P(async (ctx, email) => {
    const u = await findUser(email);
    if (u && !u.verified) { if (recentlySent(u, 'verify')) fail('Please wait a minute before asking for another code.', 429); await issueCode(u, 'verify'); }
    return true; // same answer whether or not the account exists
  }),
  login: P(async (ctx, email, password) => {
    email = clean(email, 80).toLowerCase(); password = String(password || '').slice(0, 200);
    const a = (await pool.query('SELECT * FROM admins WHERE email=$1', [email])).rows[0];
    const u = a ? null : await findUser(email);
    const ok = await bcrypt.compare(password, a ? a.password_hash : u ? u.password_hash : DUMMY_HASH);
    if (!ok || (!a && !u)) fail('Incorrect email or password.', 401);
    if (a) { signIn(ctx, 'admin', a.id); return { role: 'admin' }; }
    if (!u.verified) fail('Please confirm your email first. Enter the 6-digit code we sent you.', 403, 'VERIFY');
    await pool.query('UPDATE users SET last_login=now() WHERE id=$1', [u.id]);
    signIn(ctx, 'user', u.id);
    return { role: 'user' };
  }),
  logout: P(async ctx => { ctx.res.clearCookie('adm', cookieOpts); ctx.res.clearCookie('usr', cookieOpts); return true; }),
  forgotPassword: P(async (ctx, email) => {
    if (!smtpReady()) fail('Password reset needs email to be set up. Please contact the administrator.');
    const u = await findUser(email);
    if (u && u.verified && !recentlySent(u, 'reset')) { try { await issueCode(u, 'reset'); } catch (e) { console.error('reset code not sent'); } }
    return true; // same answer whether or not the account exists
  }),
  resetPassword: P(async (ctx, email, code, password) => {
    checkPassword(password);
    const u = await findUser(email);
    if (!(await codeOk(u, code, 'reset'))) fail('That code is not correct or has expired. Ask for a new one.', 400);
    await pool.query('UPDATE users SET password_hash=$2, verified=true, last_login=now() WHERE id=$1', [u.id, await bcrypt.hash(password, 12)]); await clearCode(u.id);
    signIn(ctx, 'user', u.id);
    return { role: 'user' };
  }),

  /* ---------- data for the page ---------- */
  getState: P(async ctx => {
    const me = ctx.admin ? { role: 'admin', name: 'Administrator', email: ctx.admin.email }
      : ctx.user ? { role: 'user', name: ctx.user.name, email: ctx.user.email, department: ctx.user.department } : null;
    const deptRows = (await pool.query('SELECT name FROM departments ORDER BY name')).rows.map(d => d.name);
    if (!me) return { me: null, now: Date.now(), auth: { domains: domains(), verification: needVerify(), depts: deptRows, reset: smtpReady() } };
    const [rooms, ccs, reqs] = await Promise.all([
      pool.query('SELECT * FROM rooms ORDER BY sort, id'),
      pool.query('SELECT name, email FROM cc_emails ORDER BY name'),
      pool.query('SELECT * FROM requests ORDER BY created_at'),
    ]);
    const bn = {};
    rooms.rows.forEach(r => { if (!(r.building in bn)) bn[r.building] = r.building_name; });
    const out = {
      me, now: Date.now(), bn, depts: deptRows, ccs: ccs.rows,
      rooms: rooms.rows.map(r => ({ id: r.id, b: r.building, f: r.floor, note: r.description, off: r.unavailable })),
      bookings: reqs.rows.map(r => toBooking(r, ctx)), users: [],
    };
    if (ctx.admin) out.users = (await pool.query('SELECT id, email, name, department, verified, created_at, last_login FROM users ORDER BY created_at DESC')).rows
      .map(x => ({ id: x.id, email: x.email, name: x.name, department: x.department, verified: x.verified, created: +new Date(x.created_at), last: x.last_login ? +new Date(x.last_login) : null }));
    return out;
  }),

  /* ---------- requesters ---------- */
  submitRequest: U(async (ctx, json) => {
    let b; try { b = typeof json === 'string' ? JSON.parse(json) : json; } catch (e) { fail('Invalid request.'); }
    b = b || {};
    // name and email always come from the signed-in account, never from the form
    const req = { room: clean(b.room, 20), date: clean(b.date, 10), dateTo: clean(b.dateTo || b.date, 10), who: ctx.user.name, contact: ctx.user.email,
      dept: clean(b.dept, 60) || ctx.user.department, why: clean(b.why, 100), pax: Math.max(1, Math.min(1000, parseInt(b.pax, 10) || 1)) };
    if (!req.why) fail('Please describe the purpose of the reservation.');
    if (!DATE_RE.test(req.date) || !DATE_RE.test(req.dateTo)) fail('Choose valid dates.');
    req.days = (Array.isArray(b.days) ? b.days : []).slice(0, Rules.MAXDAYS + 1)
      .map(d => ({ date: clean(d && d.date, 10), start: clean(d && d.start, 5), end: clean(d && d.end, 5) }));
    if (!req.days.length || req.days.some(d => !DATE_RE.test(d.date) || !TIME_RE.test(d.start) || !TIME_RE.test(d.end) || Rules.mins(d.start) % 30 || Rules.mins(d.end) % 30)) fail('Invalid times.');
    const room = (await pool.query('SELECT unavailable FROM rooms WHERE id=$1', [req.room])).rows[0];
    if (!room || room.unavailable) fail('That room is not available for requests.');
    const depts = (await pool.query('SELECT name FROM departments')).rows.map(r => r.name);
    if (depts.length && !depts.includes(req.dept)) fail('Choose a department from the list.');
    const allowed = (await pool.query('SELECT email FROM cc_emails')).rows.map(r => r.email.toLowerCase());
    const cc = [...new Set((Array.isArray(b.cc) ? b.cc : []).map(String).filter(e => allowed.includes(e.toLowerCase())))];
    const bad = Rules.validate(req, await liveBetween(req.room, req.date, req.dateTo), todayIso(), { date: fdate, time: t12 }, nowMin());
    if (bad) fail(bad);
    const id = crypto.randomBytes(6).toString('hex');
    try {
      await tx(async c => {
        await c.query(`INSERT INTO requests (id, room_id, date_from, date_to, days, who, contact, dept, pax, why, owner, cc)
                       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [id, req.room, req.date, req.dateTo, JSON.stringify(req.days), req.who, req.contact, req.dept, req.pax, req.why, 'u' + ctx.user.id, cc]);
        for (const d of req.days) await c.query('INSERT INTO request_days (request_id, room_id, day, start_min, end_min) VALUES ($1,$2,$3,$4,$5)',
          [id, req.room, d.date, Rules.mins(d.start), Rules.mins(d.end)]);
      });
    } catch (e) { if (e.code === '23P01') fail('Someone just booked that time. Please pick another time.', 409); throw e; }
    return true;
  }),

  cancelRequest: U(async (ctx, id) => tx(async c => {
    id = clean(id, 20);
    const r = (await c.query('SELECT status, owner FROM requests WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (!r || r.owner !== 'u' + ctx.user.id) fail('Request not found.', 404); // not yours: same answer as "does not exist"
    if (r.status !== 'pending') fail('Only requests that are awaiting approval can be cancelled.');
    await setStatus(c, id, 'cancelled');
    return true;
  })),

  /* ---------- admin: requests ---------- */
  adminDecide: A(async (ctx, id, status, remarks) => {
    id = clean(id, 20); remarks = clean(remarks, 300);
    if (status !== 'approved' && status !== 'rejected') fail('Invalid decision.');
    if (status === 'rejected' && remarks.length < 5) fail('Please write a remark explaining why it is not approved.');
    await tx(async c => {
      const r = (await c.query('SELECT * FROM requests WHERE id=$1 FOR UPDATE', [id])).rows[0];
      if (!r) fail('Request not found.', 404);
      if (r.status !== 'pending') fail('This request was already ' + r.status + '.', 409);
      if (status === 'approved') {
        const rm = (await c.query('SELECT unavailable FROM rooms WHERE id=$1', [r.room_id])).rows[0];
        if (!rm || rm.unavailable) fail('That room is unavailable. Make it available first, or disapprove the request.');
      }
      await c.query('UPDATE requests SET decided_at=now(), decided_by=$2, reason=$3 WHERE id=$1', [id, ctx.admin.email, status === 'rejected' ? remarks : null]);
      await setStatus(c, id, status);
    });
    const row = (await pool.query('SELECT r.*, m.description AS room_note FROM requests r LEFT JOIN rooms m ON m.id=r.room_id WHERE r.id=$1', [id])).rows[0];
    const emailed = await sendDecisionEmail(row);
    if (emailed) await pool.query('UPDATE requests SET emailed_at=now() WHERE id=$1', [id]);
    return { emailed };
  }),
  adminCancelRequest: A(async (ctx, id) => tx(async c => { await setStatus(c, clean(id, 20), 'cancelled'); return true; })),
  adminDeleteRequest: A(async (ctx, id) => {
    const r = (await pool.query('SELECT status FROM requests WHERE id=$1', [clean(id, 20)])).rows[0];
    if (!r) fail('Request not found.', 404);
    if (r.status === 'pending' || r.status === 'approved') fail('Cancel or disapprove this request before deleting it.');
    await pool.query('DELETE FROM requests WHERE id=$1', [clean(id, 20)]);
    return true;
  }),

  /* ---------- admin: users ---------- */
  adminRemoveUser: A(async (ctx, id) => {
    if (!(await pool.query('DELETE FROM users WHERE id=$1', [parseInt(id, 10) || 0])).rowCount) fail('User not found.', 404);
    return true; // their sessions stop working immediately (every request re-checks the account)
  }),

  /* ---------- admin: rooms ---------- */
  adminAddRoom: A(async (ctx, r) => {
    r = r || {};
    const id = clean(r.id, 20).toUpperCase(), bk = clean(r.b, 4).toUpperCase();
    if (!/^[A-Z0-9]{1,4}$/.test(bk)) fail('Building code must be 1-4 letters or numbers.');
    if (!/^[A-Z0-9-]+$/.test(id) || !id.startsWith(bk)) fail('Invalid room code.');
    if (!FLOORS.includes(r.f)) fail('Choose a floor.');
    return tx(async c => {
      if ((await c.query('SELECT 1 FROM rooms WHERE id=$1', [id])).rowCount) fail(id + ' already exists.');
      const b = (await c.query('SELECT building_name FROM rooms WHERE building=$1 LIMIT 1', [bk])).rows[0];
      const bname = b ? b.building_name : clean(r.bname, 40);
      if (!bname) fail('Enter a building name.');
      const sort = (await c.query('SELECT COALESCE(MAX(sort),0)+1 AS n FROM rooms')).rows[0].n;
      await c.query('INSERT INTO rooms (id, building, building_name, floor, description, sort) VALUES ($1,$2,$3,$4,$5,$6)', [id, bk, bname, r.f, clean(r.note, 60), sort]);
      return true;
    });
  }),
  adminSetRoomStatus: A(async (ctx, id, off) => {
    if (!(await pool.query('UPDATE rooms SET unavailable=$2 WHERE id=$1', [clean(id, 20), !!off])).rowCount) fail('Room not found.', 404);
    return true;
  }),
  adminRemoveRoom: A(async (ctx, id) => {
    id = clean(id, 20);
    const n = (await pool.query(`SELECT count(*)::int AS n FROM requests WHERE room_id=$1 AND status IN ('pending','approved') AND date_to>=$2`, [id, todayIso()])).rows[0].n;
    if (n) fail(id + ' has ' + n + ' active request' + (n > 1 ? 's' : '') + '. Reject or cancel them first.');
    if (!(await pool.query('DELETE FROM rooms WHERE id=$1', [id])).rowCount) fail('Room not found.', 404);
    return true;
  }),

  /* ---------- admin: departments and CC emails ---------- */
  adminAddDept: A(async (ctx, name) => {
    const n = clean(name, 60); if (!n) fail('Enter a department name.');
    if ((await pool.query('SELECT 1 FROM departments WHERE lower(name)=lower($1)', [n])).rowCount) fail('That department is already in the list.');
    await pool.query('INSERT INTO departments (name) VALUES ($1)', [n]); return true;
  }),
  adminRemoveDept: A(async (ctx, name) => { await pool.query('DELETE FROM departments WHERE name=$1', [clean(name, 60)]); return true; }),
  adminAddCc: A(async (ctx, name, email) => {
    const e = clean(email, 80).toLowerCase(); if (!EMAIL.test(e)) fail('Enter a valid email address.');
    if ((await pool.query('SELECT 1 FROM cc_emails WHERE email=$1', [e])).rowCount) fail('That email is already in the list.');
    await pool.query('INSERT INTO cc_emails (email, name) VALUES ($1,$2)', [e, clean(name, 60) || e]); return true;
  }),
  adminRemoveCc: A(async (ctx, email) => { await pool.query('DELETE FROM cc_emails WHERE email=$1', [clean(email, 80).toLowerCase()]); return true; }),
};
module.exports = handlers;
module.exports.cookieOpts = cookieOpts;
