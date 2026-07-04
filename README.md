# Hustling Collaborators — Instagram Reels & Profile Analytics

Last updated: July 2026

A working POC for influencer-marketing teams to analyze Instagram reels and profile engagement in bulk.

## What this build includes

- App login with credentials from `.env`
- Reel Analysis tab
- Profile Engagement tab
- Stop / cancel running jobs with partial-download support
- Excel / CSV / TXT upload support
- Excel export with original columns preserved
- Invalid URLs exported as `invalid url` and numeric metrics forced to `0`
- Hidden Developer Mode (click the **HC** logo exactly **5 times**)
- Instagram account storage in **MongoDB Atlas**
- Auto-migration from legacy NeDB files and cookie JSON files on first boot
- Owner dashboard for users, usage, login history, and active sessions
- Telegram alerts for login events, account failures, and daily summary

---

## Tech stack

- Node.js
- Express
- Playwright
- **MongoDB Atlas** (via the native `mongodb` driver — no Mongoose)
- XLSX / CSV parsing
- Telegram Bot API

---

## Quick start

### 1) Install

```bash
cd reelu-poc
npm install
```

If Playwright Chromium is missing:

```bash
npx playwright install chromium
```

On Linux servers you may also need:

```bash
npx playwright install-deps chromium
```

### 2) Configure

```bash
cp .env.example .env
```

Edit `.env` and set at minimum:

```bash
# MongoDB Atlas connection string (REQUIRED)
MONGODB_URI=mongodb+srv://user:pass@cluster.mongodb.net/hc-analytics?retryWrites=true&w=majority
MONGODB_DB_NAME=hc-analytics

PORT=3000
APP_EMAIL=client@company.com
APP_PASSWORD=secure_password
DEBUG_PASSWORD=dev_password
```

#### Getting a MongoDB Atlas connection string

1. Go to [https://cloud.mongodb.com](https://cloud.mongodb.com) and create a free account
2. Create a new cluster (the free M0 tier is sufficient)
3. Under **Database Access**, create a database user
4. Under **Network Access**, add your server's IP (or `0.0.0.0/0` for all IPs)
5. Click **Connect** → **Drivers** → copy the connection string
6. Replace `<password>` with your database user's password

### 3) Run

```bash
npm start
```

Open:

```text
http://localhost:3000
```

On first startup with existing NeDB data, the app will automatically:
1. Connect to MongoDB Atlas
2. Migrate all data from `data/db/*.db` into MongoDB
3. Rename `data/db/` → `data/db-migrated/` so migration doesn't re-run

---

## Login

Default login is seeded from `.env`:

- `APP_EMAIL`
- `APP_PASSWORD`

These are stored in MongoDB on first boot. You can later change the password from the Owner Dashboard.

---

## Hidden Developer Mode

Developer Mode is hidden from normal users.

### Unlock

Click the **HC** logo exactly **5 times**, then enter `DEBUG_PASSWORD`.

### Developer / Owner features

- Add / remove Instagram accounts
- Browser login or paste cookies
- Runtime proxy / delay / debug settings
- Debug dump downloads
- Usage stats
- Change client passwords remotely
- Add extra app users
- View active users, IPs, devices, login history
- Reset analysis counters without deleting accounts

---

## Reel Analysis

### Input methods

- Paste reel URLs directly
- Upload `.xlsx`, `.xls`, `.csv`, or `.txt`

### Accepted spreadsheet columns

Any one of:

- `URL`
- `Link`
- `Reel Link`
- `Reel URL`

### TXT format

One reel URL per line.

### Reel output columns

Your original columns are preserved, then these are appended:

- Username
- Followers
- Likes
- Views
- Shares
- Comments
- Reel Link
- Status

### Invalid reel handling

- Output reel link becomes `invalid url`
- Likes / Views / Shares / Comments / Followers become `0`
- No `N/A` in numeric result fields

---

## Profile Engagement Analysis

### Input methods

- Paste profile URLs directly
- Upload `.xlsx`, `.xls`, `.csv`, or `.txt`

### Accepted spreadsheet columns

Any one of:

- `Profile URL`
- `Profile`
- `URL`

### TXT format

One profile URL per line.

### Post-count options

- 5
- 10
- 15
- 20

### Profile rules implemented

- Recent profile posts are analyzed
- **Pinned posts are skipped automatically**
- Per-post breakdown is available in the UI
- Excel export includes:
  - **Sheet 1:** profile summary
  - **Sheet 2:** post-by-post breakdown

### Profile output columns

Your original columns are preserved, then these are appended:

- Profile URL
- Username
- Followers
- Total Likes
- Total Views
- Total Comments
- Engagement Rate (%)
- Weighted Engagement (%)
- Posts Analyzed
- Status

### Engagement formulas used

#### Average Engagement (%)

Mean of each analyzed post's engagement:

```text
post engagement = ((likes + comments) / followers) * 100
average engagement = mean(post engagement for analyzed posts)
```

#### Weighted Engagement (%)

```text
weighted engagement = ((total likes + total comments) / (followers * posts analyzed)) * 100
```

### Invalid profile handling

- Output profile URL becomes `invalid url`
- Followers / Likes / Views / Comments / Engagement metrics become `0`
- No `N/A` in numeric result fields

---

## Stop / Cancel

Both Reel Analysis and Profile Analysis support stopping jobs.

### Behavior

- Click **Stop** while a job is running
- The current item finishes, then the job stops
- Partial results stay available
- Partial Excel / CSV export still works
- Completed rows still count toward usage totals

---

## Smart file handling

Supported uploads:

- `.xlsx`
- `.xls`
- `.csv`
- `.txt`

Validation behavior:

- Reel uploads require one of the accepted reel URL column names
- Profile uploads require one of the accepted profile URL column names
- Missing columns return clear API / UI errors

---

## Instagram accounts

The scraper needs at least one valid logged-in Instagram account.

### Option A — Browser Login (primarily for local maintenance)

In Developer Mode:

1. Open **Instagram accounts**
2. Use **Browser Login**
3. Enter a label like `acc1`
4. Finish login in the Playwright browser window
5. Cookies are saved into MongoDB automatically

> **Important:** Browser Login requires a visible browser window (`LOGIN_HEADFUL=true`, the default). It is designed for **local use** — running the app on your laptop or desktop, logging into Instagram, and having the cookies stored in MongoDB Atlas.

> **How cloud deployments work:** Once you log in locally, the cookies are stored in MongoDB Atlas. Your deployed application on Railway/Render/Fly.io/Koyeb connects to the **same MongoDB Atlas database**, so it automatically picks up those cookies and uses them for scraping. No login is needed on the server.

> **If Instagram expires a session:** Simply run the app locally again, perform Browser Login again, and the deployed application will automatically begin using the updated cookies — because both applications share the same MongoDB Atlas database.

> **On headless servers:** If you see the startup warning `LOGIN_HEADFUL=true but no display server detected`, that's expected. Browser Login won't work on that server. Use Paste Cookies instead, or log in locally and let the cloud app use the shared MongoDB.

### Option B — Paste Cookies

In Developer Mode:

1. Open **Paste Cookies**
2. Enter a label
3. Paste either:
   - cookie JSON export, or
   - `sessionid=...; csrftoken=...`
4. Save

Paste Cookies works everywhere — locally and on cloud servers.

### Account storage

Accounts are stored in the MongoDB `accounts` collection.

Legacy cookie files in `data/cookies/*.json` are auto-migrated on startup.

Legacy NeDB files in `data/db/` are auto-migrated to MongoDB on first startup after upgrade.

---

## Telegram alerts

Optional but supported.

### Supported alerts

- New successful login
- Failed login attempt
- Instagram account failure during scraping
- Daily summary at **11:00 PM** by default

### Configure

Set in `.env`:

```bash
ALERTS_ENABLED=true
ALERT_TYPE=telegram
TELEGRAM_BOT_TOKEN=your_bot_token
TELEGRAM_CHAT_ID=your_chat_id
DAILY_SUMMARY_HOUR=23
DAILY_SUMMARY_MINUTE=0
```

### Bot setup

1. Open Telegram and search `@BotFather`
2. Create a bot with `/newbot`
3. Send a message to your bot
4. Get chat ID from:

```text
https://api.telegram.org/bot<token>/getUpdates
```

---

## Owner dashboard

The Owner Dashboard inside Developer Mode shows:

- Total reel jobs
- Total profile jobs
- Reel items completed
- Profile items completed
- Active users
- Login history
- App user management

### App user management

You can:

- add new users
- disable / enable users
- change user passwords
- delete non-default users

---

## Database storage

All persistent data lives in **MongoDB Atlas**.

### Collections

| Collection | Purpose |
|---|---|
| `users` | App login users (email, password hash, role) |
| `accounts` | Instagram account cookies and health |
| `loginHistory` | Login attempt log (email, IP, success/fail) |
| `usageLogs` | Per-job usage events |
| `settings` | Key-value store (usage stats, daily summary state, etc.) |

### NeDB → MongoDB migration

If you are upgrading from a previous version that used NeDB:

1. Set `MONGODB_URI` in your `.env`
2. Start the app — it will automatically:
   - Read all `data/db/*.db` files
   - Insert documents into the corresponding MongoDB collections
   - Rename `data/db/` → `data/db-migrated/`
3. Subsequent starts will skip migration (no `.db` files found)

### Legacy cookie file migration

Cookie JSON files in `data/cookies/*.json` are still auto-migrated on startup (same as before).

---

## Environment variables

### Required

| Variable | Purpose |
|---|---|
| `MONGODB_URI` | MongoDB Atlas connection string |
| `APP_EMAIL` | default app login email |
| `APP_PASSWORD` | default app login password |
| `DEBUG_PASSWORD` | developer mode password |

### Common optional

| Variable | Default | Purpose |
|---|---:|---|
| `MONGODB_DB_NAME` | `hc-analytics` | MongoDB database name |
| `PORT` | `3000` | app port |
| `APP_TIMEZONE` | `Asia/Kolkata` | timezone for daily summary |
| `SESSION_TTL_HOURS` | `24` | app session lifetime |
| `SCRAPE_DELAY_MS` | `4000` | delay between items |
| `SETTLE_MS` | `600` | page settle wait |
| `FAST_MODE` | `true` | block heavy media resources |
| `LOGIN_HEADFUL` | `true` | visible browser for Instagram login |
| `SCRAPE_HEADLESS` | `true` | headless scraping browser |
| `DEBUG_DUMP` | `false` | write debug dump files |
| `ALERTS_ENABLED` | `false` | enable Telegram alerts |
| `ENABLE_PROXY` | `false` | enable IPRoyal proxy |
| `GRAPH_API_TOKEN` | empty | optional owned-media fallback |

See `.env.example` for the full template.

---

## File structure

```text
reelu-poc/
├── .env
├── .env.example
├── Dockerfile
├── package.json
├── public/
│   ├── index.html
│   └── app.js
├── src/
│   ├── server.js
│   ├── config.js
│   ├── database.js        ← MongoDB Atlas layer (+ NeDB migration)
│   ├── admin.js
│   ├── alerts.js
│   ├── accountManager.js
│   ├── login.js
│   ├── scraper.js
│   ├── profileScraper.js
│   ├── fileUtils.js
│   ├── profileFileUtils.js
│   ├── graphApi.js
│   ├── proxyRelay.js
│   ├── debugDump.js
│   └── logger.js
└── data/
    ├── cookies/           ← legacy cookie files (auto-migrated)
    ├── uploads/           ← temporary (deleted after processing)
    ├── exports/           ← temporary (generated on download)
    ├── debug/             ← debug dumps (filesystem-based)
    └── db/                ← legacy NeDB files (migrated on first boot)
```

---

## Deployment

### Railway

```bash
railway init
railway up
```

Then set environment variables in Railway dashboard:
- `MONGODB_URI` — your Atlas connection string
- `APP_EMAIL`, `APP_PASSWORD`, `DEBUG_PASSWORD`
- All other variables from `.env.example` as needed

### Render

1. Connect your repo
2. Set **Build Command**: `npm install && npx playwright install chromium --with-deps`
3. Set **Start Command**: `npm start`
4. Add environment variables (especially `MONGODB_URI`)

### Fly.io / Koyeb

1. Set environment variables (especially `MONGODB_URI`)
2. Deploy with the Dockerfile

### Docker

```bash
docker build -t hc-analytics .
docker run -p 3000:3000 --env-file .env hc-analytics
```

### VM / Droplet

```bash
npm install
npm start
```

Use PM2 in production if needed.

---

## Troubleshooting

| Issue | What to check |
|---|---|
| `MONGODB_URI is not set` error | add `MONGODB_URI` to your `.env` file |
| MongoDB connection timeout | check your Atlas Network Access whitelist (add `0.0.0.0/0` for testing) |
| No active Instagram accounts | add or refresh accounts in Developer Mode |
| Redirected to login / checkpoint | account cookies are stale, re-login |
| Missing file column error | rename sheet column to a supported name |
| All metrics are 0 | account may be rate-limited or Instagram changed response shape |
| Proxy enable fails | verify host / port / username / password in `.env` |
| Telegram alerts not sending | confirm bot token, chat ID, and `ALERTS_ENABLED=true` |
| NeDB migration re-runs on restart | check `data/db/` still exists — it should have been renamed to `data/db-migrated/` |

---

## Notes

- This is a POC, but the main product flows are implemented.
- Instagram scraping can break if Instagram changes private endpoints or markup.
- Use only with accounts and data you are authorized to analyze.
- All persistent data lives in MongoDB Atlas — the app survives container restarts on any platform.

---

## Disclaimer

Scraping Instagram may violate their Terms of Service. Use responsibly and only for internal / authorized workflows.
