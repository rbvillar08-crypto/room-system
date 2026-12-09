const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const { pool } = require('./db');

// Starting data (used only when the tables are empty). Format: number|floor|description
const SRC={
 '4W':['4th Wing','143|G;144|G;145|G;146|G;147|G;150|G;225|2;226|2;227|2;228|2;229|2;230|2'],
 '3W':['3rd Wing','MKT|G|Marketing Office;REG|G|Registrar’s Office;105|G|Conference Room;219|2;220|2;221|2;222|2;223|2;312|3;313|3;314|3;315|3;413|4|Laboratory Skills Lab 2, amphitheater type;414|4|Chemistry Lab, high stool chairs;511|5;512|5;513|5|Anaphy Lab;514|5|Micro Para, high stool chairs'],
 '2W':['2nd Wing','509|5|Psychology Lab;510|5;102|G;103|G;104|G;215|2;216|2;217|2|Computer Lab;308|3|Library 1;307|3|Library 2;306A|3|Room 306-A;306B|3|Room 306-B'],
 '1W':['1st Wing','301|3;302|3;303|3;304|3;305|3;402|4;403|4;404|4;405|4;501|5;502|5;503|5;504|5;505|5'],
 'BE':['Bookend','5|6|Room 5-BE;4|5|Room 4-BE;3|4|Room 3-BE;2|3|Room 2-BE;1|2|Room 1-BE;CL1|G|Computer Lab 1-BE'],
 'AUD':['Auditorium','|G|Auditorium']
};
const DEPTS = ['College of Allied Health', 'College of Business', 'College of Education', 'College of Information Technology', 'Library', 'Marketing Office', 'Registrar’s Office', 'Student Affairs'];

(async () => {
  await pool.query(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));

  if (!(await pool.query('SELECT 1 FROM rooms LIMIT 1')).rowCount) {
    let sort = 0;
    for (const b in SRC) {
      for (const sp of SRC[b][1].split(';')) {
        const p = sp.split('|'), n = p[0], note = p[2] || (/^\d+$/.test(n) && b !== 'BE' ? 'Room ' + n : '');
        await pool.query('INSERT INTO rooms (id, building, building_name, floor, description, sort) VALUES ($1,$2,$3,$4,$5,$6)',
          [n ? b + '-' + n : b, b, SRC[b][0], p[1], note, ++sort]);
      }
    }
    console.log('Rooms added.');
  }
  if (!(await pool.query('SELECT 1 FROM departments LIMIT 1')).rowCount) {
    for (const d of DEPTS) await pool.query('INSERT INTO departments (name) VALUES ($1)', [d]);
    console.log('Departments added.');
  }
  // Administrator accounts.
  // If ADMIN_EMAIL and ADMIN_PASSWORD are both set, that account is created (or its password is reset) on every start.
  // After you have signed in successfully, DELETE ADMIN_PASSWORD from the variables.
  // REMOVE_ADMIN_EMAILS (comma separated) deletes unwanted accounts, e.g. one made by mistake.
  const { ADMIN_EMAIL, ADMIN_PASSWORD, REMOVE_ADMIN_EMAILS } = process.env;
  const mine = (ADMIN_EMAIL || '').trim().toLowerCase();
  if (REMOVE_ADMIN_EMAILS) {
    for (const e of REMOVE_ADMIN_EMAILS.split(',').map(x => x.trim().toLowerCase()).filter(x => x && x !== mine)) {
      const r = await pool.query('DELETE FROM admins WHERE email=$1', [e]);
      if (r.rowCount) console.log('Administrator removed: ' + e);
    }
  }
  if (mine && ADMIN_PASSWORD) {
    if (ADMIN_PASSWORD.length < 10) throw new Error('ADMIN_PASSWORD must be at least 10 characters.');
    await pool.query(
      'INSERT INTO admins (email, password_hash) VALUES ($1,$2) ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash',
      [mine, await bcrypt.hash(ADMIN_PASSWORD, 12)]);
    console.log('Administrator saved: ' + mine + '. Now delete ADMIN_PASSWORD from your variables.');
  }
  const list = (await pool.query('SELECT email FROM admins ORDER BY id')).rows.map(r => r.email);
  console.log('Administrator accounts that can sign in: ' + (list.join(', ') || '(none yet, set ADMIN_EMAIL and ADMIN_PASSWORD)'));
  await pool.end();
})().catch(e => { console.error(e); process.exit(1); });
