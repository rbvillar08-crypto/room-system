// Usage: npm run create-admin -- someone@school.edu "a-long-password"
// Creates an administrator, or changes the password if the email already exists.
require('dotenv').config();
const bcrypt = require('bcryptjs');
const { pool } = require('./db');
(async () => {
  const [email, password] = process.argv.slice(2);
  if (!email || !password || password.length < 10) { console.log('Usage: npm run create-admin -- email "password (10+ characters)"'); process.exit(1); }
  await pool.query(
    'INSERT INTO admins (email, password_hash) VALUES ($1,$2) ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash',
    [email.trim().toLowerCase(), await bcrypt.hash(password, 12)]);
  console.log('Administrator saved: ' + email);
  await pool.end();
})().catch(e => { console.error(e); process.exit(1); });
