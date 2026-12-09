const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { pool, tx } = require('./db');
const Rules = require('./rules');
const { sendDecisionEmail } = require('./mail');

const TZ = 'Asia/Manila';
const FLOORS = ['G', '2', '3', '4', '5', '6'];
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/, TIME_RE = /^\d{2}:\d{2}$/;
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10);
const cookieOpts = { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path: '/' };

const fail = (m, s = 400) => { const e = new Error(m); e.status = s; throw e; };
const clean = (s, n) => String(s == null ? '' : s).trim().slice(0, n);
const todayIso = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
const nowMin = () => { const p = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date()).split(':'); return (+p[0] % 24) * 60 + +p[1]; };
const fdate = d => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
const t12 = t => { const [h, m] = String(t).split(':').map(Number); return ((h + 11) % 12 + 1) + ':' + String(m).padStart(2, '0') + (h < 12 ? ' AM' : ' PM'); };

const toBooking = (r, admin, owner) => ({
  id: r.id, room: r.room_id, date: r.date_from, dateTo: r.date_to, days: r.days,
  start: r.days[0].start, end: r.days[0].end, who: r.who, contact: admin ? r.contact : '',
  dept: r.dept, pax: r.pax, why: r.why, status: r.status, created: +new Date(r.created_at),
  decided: r.decided_at ? +new Date(r.decided_at) : undefined, reason: r.reason || undefined,
  emailed: r.emailed_at ? +new Date(r.emailed_at) : undefined, cc: admin ? r.cc : [], mine: !!owner && r.owner === owner,
});
const setStatus = async (c, id, status) => {
  await c.query('UPDATE requests SET status=$2 WHERE id=$1', [id, status]);
  await c.query('UPDATE request_days SET active=$2 WHERE request_id=$1', [id, status === 'pending' || status === 'approved']);
};
const liveBetween = async (room, from, to) => (await pool.query(
  `SELECT id, room_id, date_from, date_to, days, status FROM requests
   WHERE room_id=$1 AND status IN ('pending','approved') AND date_to>=$2 AND date_from<=$3`, [room, from, to]))
  .rows.map(r => ({ id: r.id, room: r.room_id, date: r.date_from, dateTo: r.date_to, days: r.days, status: r.status }));

/* A = administrators only. Every handler gets (ctx, args): ctx = { admin, owner, res }. */
const A = f => async (ctx, args) => { if (!ctx.admin) fail('Please sign in as an administrator.', 401); return f(ctx, ...args); };
const P = f => async (ctx, args) => f(ctx, ...args);

const handlers = {
  /* ---------- public ---------- */
  getState: P(async ctx => {
    const [rooms, depts, ccs, reqs] = await Promise.all([
      pool.query('SELECT * FROM rooms ORDER BY sort, id'),
      pool.query('SELECT name FROM departments ORDER BY name'),
      pool.query('SELECT name, email FROM cc_emails ORDER BY name'),
      pool.query('SELECT * FROM requests ORDER BY created_at'),
    ]);
    const bn = {};
    rooms.rows.forEach(r => { if (!(r.building in bn)) bn[r.building] = r.building_name; });
    return {
      admin: !!ctx.admin, now: Date.now(), bn,
      rooms: rooms.rows.map(r => ({ id: r.id, b: r.building, f: r.floor, note: r.description, off: r.unavailable })),
      depts: depts.rows.map(d => d.name), ccs: ccs.rows,
      bookings: reqs.rows.map(r => toBooking(r, !!ctx.admin, ctx.owner)),
    };
  }),

  submitRequest: P(async (ctx, json) => {
    let b; try { b = typeof json === 'string' ? JSON.parse(json) : json; } catch (e) { fail('Invalid request.'); }
    b = b || {};
    const req = { room: clean(b.room, 20), date: clean(b.date, 10), dateTo: clean(b.dateTo || b.date, 10), who: clean(b.who, 60),
      contact: clean(b.contact, 80).toLowerCase(), dept: clean(b.dept, 60), why: clean(b.why, 100),
      pax: Math.max(1, Math.min(1000, parseInt(b.pax, 10) || 1)) };
    if (!EMAIL.test(req.contact)) fail('Enter a valid email address.');
    if (!req.who || !req.why) fail('Name and purpose are required.');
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
          [id, req.room, req.date, req.dateTo, JSON.stringify(req.days), req.who, req.contact, req.dept, req.pax, req.why, ctx.owner, cc]);
        for (const d of req.days) await c.query('INSERT INTO request_days (request_id, room_id, day, start_min, end_min) VALUES ($1,$2,$3,$4,$5)',
          [id, req.room, d.date, Rules.mins(d.start), Rules.mins(d.end)]);
      });
    } catch (e) { if (e.code === '23P01') fail('Someone just booked that time. Please pick another time.', 409); throw e; }
    return true;
  }),

  cancelRequest: P(async (ctx, id) => tx(async c => {
    const r = (await c.query('SELECT status, owner FROM requests WHERE id=$1 FOR UPDATE', [clean(id, 20)])).rows[0];
    if (!r) fail('Request not found.', 404);
    if (r.status !== 'pending') fail('Only requests that are awaiting approval can be cancelled.');
    if (!ctx.owner || r.owner !== ctx.owner) fail('Only the person who made this request can cancel it.', 403);
    await setStatus(c, clean(id, 20), 'cancelled');
    return true;
  })),

  /* ---------- admin session ---------- */
  adminLogin: P(async (ctx, email, password) => {
    const a = (await pool.query('SELECT * FROM admins WHERE email=$1', [clean(email, 80).toLowerCase()])).rows[0];
    const ok = await bcrypt.compare(String(password || '').slice(0, 200), a ? a.password_hash : DUMMY_HASH);
    if (!a || !ok) fail('Incorrect email or password.', 401);
    ctx.res.cookie('adm', jwt.sign({ id: a.id }, process.env.JWT_SECRET, { expiresIn: '8h' }), { ...cookieOpts, maxAge: 8 * 3600 * 1000 });
    return true;
  }),
  adminLogout: P(async ctx => { ctx.res.clearCookie('adm', cookieOpts); return true; }),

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
    const ex = (await pool.query('SELECT 1 FROM departments WHERE lower(name)=lower($1)', [n])).rowCount;
    if (ex) fail('That department is already in the list.');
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
