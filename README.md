# SJCDC Room Management System

A web system for requesting and managing rooms. Two kinds of users:

| User | Needs an account? | Can do |
|---|---|---|
| **Requester** | No | See rooms and free times, send a request (single or multi-day), pick CC recipients, cancel **their own** pending request, see all requests |
| **Administrator** | Yes (email + password) | Approve / disapprove (with remarks), cancel or delete requests, add / remove rooms and mark them unavailable, manage departments and CC emails |

When an administrator decides a request, the requester (and chosen CC people) get an email automatically.

## How it is built

```
Browser ──► Vercel (the web page + security headers)
               │  /api/* is forwarded to Railway (so cookies stay on one address)
               ▼
            Railway: API (Node.js)  ──►  Railway: PostgreSQL database
                          │
                          └──► your email server (SMTP)
```

```
room-system/
├─ vercel.json            Vercel settings: forwards /api to Railway, security headers
├─ public/
│  └─ index.html          The whole web page (requester + administration)
└─ server/                The API, deployed on Railway
   ├─ package.json
   ├─ .env.example        List of every setting (copy to .env for local use)
   └─ src/
      ├─ index.js         Security, cookies, rate limits, routes
      ├─ handlers.js      ALL features live here (one function per action)
      ├─ rules.js         Booking rules (overlaps, per-day times, limits), same code as the page
      ├─ mail.js          The approval / disapproval email
      ├─ schema.sql       Database tables (runs automatically)
      ├─ migrate.js       Creates tables, starting rooms and departments, first admin
      ├─ create-admin.js  Adds or resets an administrator
      └─ db.js            Database connection
```

Starting rooms are loaded automatically on first start. The database refuses double bookings by itself, even if two people press Send at the same second.

---

## Step by step: put it online

You need free accounts on **GitHub**, **Railway** and **Vercel**. Do the steps in this order.

### Step 1. Put the code on GitHub
1. On github.com click **New repository**, name it `room-system`, keep it **Private**, click **Create**.
2. Unzip this folder on your computer. In the new repository click **Add file > Upload files**, drag in everything inside `room-system` (keep the `public` and `server` folders), and click **Commit changes**.
   Make sure `server/.env.example` is there and that you never upload a real `.env` file.

### Step 2. Railway: database and API
1. Go to railway.com, sign in with GitHub, click **New Project > Provision PostgreSQL**. Wait until it is green.
2. In the same project click **+ New > GitHub Repo** and choose `room-system`. Railway creates a service.
3. Open that service > **Settings**:
   - **Root Directory**: `server`
   - Start command: leave empty (it uses `npm start`, which prepares the database, then starts the API).
4. Open **Variables** and add these (**Raw Editor** is the fastest):

   | Variable | Value |
   |---|---|
   | `NODE_ENV` | `production` |
   | `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` (use the exact name of your database service in place of `Postgres`) |
   | `JWT_SECRET` | 48+ random characters. Make one: open any terminal and run `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"` |
   | `TRUST_PROXY` | `2` |
   | `ALLOWED_ORIGIN` | `https://temporary.example` (you will fix this in Step 4) |
   | `ADMIN_EMAIL` | your administrator email |
   | `ADMIN_PASSWORD` | a long password (10+ characters). Removed again in Step 4 |
   | `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM` | your email server (see Step 6) |
   | `SIG_NAME`, `SIG_TITLE`, `SIG_ORG`, `SIG_PHONE` | your email signature, or `SIGNATURE_HTML` for a full HTML signature |

5. **Settings > Networking > Generate Domain**. Copy the address, for example `room-api-production.up.railway.app`.
6. Wait for the deployment to finish, then open `https://YOUR-DOMAIN/api/health`. You should see `{"ok":true}`. If not, open the **Deployments > View logs** tab (see Troubleshooting).

### Step 3. Vercel: the web page
1. In your GitHub repository open `vercel.json`, click the pencil icon, and replace `YOUR-RAILWAY-DOMAIN.up.railway.app` with the Railway address from Step 2. Commit.
2. On vercel.com sign in with GitHub, click **Add New > Project**, import `room-system`.
3. Framework Preset: **Other**. Leave Build Command empty. (The output folder `public` is already set in `vercel.json`.) Click **Deploy**.
4. Copy your Vercel address, for example `https://room-system.vercel.app`.

### Step 4. Connect them and lock it down
1. Back in Railway > Variables:
   - set `ALLOWED_ORIGIN` to your Vercel address (no slash at the end; several addresses can be separated with commas),
   - **delete `ADMIN_PASSWORD`** (the account already exists).
2. Railway redeploys automatically.

### Step 5. Test it
- Open your Vercel address on a phone and a computer. Rooms should appear.
- Send a test request as a requester, then open the **Administration** tab and sign in with `ADMIN_EMAIL` and your password.
- Approve the request. A message at the top says whether the email was sent.
- Try Cancel from the requester side on another request. Try signing out.

### Step 6. Email (SMTP)
You need an SMTP account that is allowed to send as your school address.
- **Google Workspace / Gmail:** turn on 2-step verification, create an **App Password** (Google Account > Security > App passwords), then use `SMTP_HOST=smtp.gmail.com`, `SMTP_PORT=587`, `SMTP_USER=your address`, `SMTP_PASS=the app password`, `MAIL_FROM="SJCDC Room Reservation <your address>"`. Your Workspace administrator may need to allow this.
- **Other options:** SendGrid, Mailgun, Brevo, Resend or your school's own mail server all provide SMTP details.
- If email fails, the decision is still saved and the administrator sees a warning.

### Step 7. Your own web address (optional)
In Vercel > Project > **Settings > Domains** add your domain and follow the DNS instructions. Then add the new address to `ALLOWED_ORIGIN` in Railway (comma separated).

---

## Day to day

**Changing rooms, departments, CC emails:** Administration > Rooms / Departments / CC Emails. No code needed.

**More administrators:** Railway CLI or the service's shell: `npm run create-admin -- someone@school.edu "a-long-password"` (also resets a forgotten password).

**Updating the system:** change the files in GitHub. Vercel and Railway redeploy by themselves. To go back, use **Deployments > Redeploy/Rollback** on either site.

**Adding a feature:** add a function to `server/src/handlers.js` (use `A(...)` for administrator-only, `P(...)` for public) and call it from the page with `call('yourFunction', [args], ...)`. Change database tables by adding `ALTER TABLE ... IF NOT EXISTS` lines to `schema.sql`; it runs on every start.

**Changing the booking rules:** edit `server/src/rules.js` and the same `Rules` block at the top of the script in `public/index.html` (they must match: the page uses it to guide people, the server enforces it).

**Backups:** In Railway open the database service > **Backups** and turn on scheduled backups (paid plans), or run `pg_dump` with the database's public URL regularly. Keep a copy somewhere outside Railway.

## Security: what is built in
- Administrator passwords are stored hashed (bcrypt) and never sent back. Login uses a signed, `HttpOnly`, `Secure` cookie that expires after 8 hours. Signing out clears it.
- Every administrator action is checked on the server, not just hidden in the page.
- Login is limited to 10 tries per 15 minutes per address. Sending requests is limited to 30 per hour.
- Only your own website may send changes (origin check plus `SameSite` cookies). Security headers are set (HTTPS only, no framing, content policy).
- All database queries are parameterised (no SQL injection). Everything shown on the page is escaped.
- Requesters' email addresses are visible to administrators only. Requesters can cancel only requests made from their own browser.
- Double bookings are blocked by the database itself.
- Every input is validated and trimmed again on the server.

## Be aware (honest limits)
- Requesters do not sign in. Identity is a private cookie, so someone who clears cookies or switches devices cannot cancel their own request (an administrator still can). Anyone can send requests, which is why spam limits exist. If you need stronger control, the next step is requester sign-in with a school email (or a link sent to that email).
- The page's script is inline, so the content policy allows `unsafe-inline`. Moving the script to its own file would let you remove it.
- Use a long unique administrator password, keep few administrators, and change `JWT_SECRET` if you suspect a leak (everyone is signed out).
- Check that Vercel's plan terms and Railway's usage pricing suit a school before relying on them. Railway bills by usage; a small API plus database is typically a few dollars a month. Check your school's data-privacy rules: the database stores names and email addresses.

## Troubleshooting
| Problem | What to check |
|---|---|
| Page says "Could not load data" | `vercel.json` destination must be your Railway address. Open `https://YOUR-RAILWAY-DOMAIN/api/health` |
| Railway deploy crashes | View logs. `JWT_SECRET` missing/short, or `DATABASE_URL` wrong (must be `${{Postgres.DATABASE_URL}}`) |
| "Forbidden" when sending | `ALLOWED_ORIGIN` must exactly match the Vercel address (https, no trailing slash) |
| Cannot sign in | Check `ADMIN_EMAIL` spelling, password 10+ chars, and that you set them before the first start. Or run `create-admin` |
| "Too many attempts" | Wait 15 minutes (login limit) |
| Email not sent | Check `SMTP_*` and `MAIL_FROM` and the logs; Gmail needs an App Password |
| Times look wrong | The server uses Asia/Manila time; to change it edit `TZ` in `handlers.js`, `mail.js` and the `MNL`/`MNLT` lines in `index.html` |

## Try it on your own computer (optional)
Install Node 18+ and PostgreSQL. In `server/`: copy `.env.example` to `.env`, fill in `DATABASE_URL`, `JWT_SECRET`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, run `npm install` then `npm start`, and open http://localhost:3001 (`SERVE_STATIC=true` serves the page from the same server).
