<div align="center">

<img src="assets/logo.svg" alt="Keep Render Alive logo" width="110">

# Keep Render Alive

**Never let your Render sites spin down.**
Ping every website every 5 minutes from a tiny, password-protected Node.js dashboard — zero dependencies, one file to run.

[![Stars](https://img.shields.io/github/stars/4sudosu/keep-render-alive?style=flat-square&logo=github)](https://github.com/4sudosu/keep-render-alive/stargazers)
[![Forks](https://img.shields.io/github/forks/4sudosu/keep-render-alive?style=flat-square&logo=github)](https://github.com/4sudosu/keep-render-alive/network/members)
[![License](https://img.shields.io/github/license/4sudosu/keep-render-alive?style=flat-square)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D18-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org)
[![Last commit](https://img.shields.io/github/last-commit/4sudosu/keep-render-alive?style=flat-square)](https://github.com/4sudosu/keep-render-alive/commits)

<br>

<a href="https://render.com/deploy?repo=https://github.com/4sudosu/keep-render-alive"><img src="https://render.com/images/deploy-to-render-button.svg" alt="Deploy to Render"></a>
[![Deploy on VPS](https://img.shields.io/badge/Deploy-VPS-0284c7?style=for-the-badge&logo=linux&logoColor=white)](#option-2--vps)
[![Deploy on Panel](https://img.shields.io/badge/Deploy-Pterodactyl-7c3aed?style=for-the-badge&logo=pterodactyl&logoColor=white)](#option-3--pterodactyl-panel)
[![Run Locally](https://img.shields.io/badge/Run-Locally-059669?style=for-the-badge&logo=gnubash&logoColor=white)](#option-4--local)

[Features](#features) · [Screenshots](#screenshots) · [How it works](#how-it-works) · [Deploy](#deploy) · [Configuration](#configuration) · [Usage](#usage) · [FAQ](#faq--troubleshooting)

</div>

---

## Screenshots

<img src="assets/dashboard.jpg" alt="Dashboard with a website card showing status, HTTP code, last ping and next ping countdown" width="100%">

<div align="center">
  <img src="assets/login.jpg" alt="Password login screen" width="480">
  <br><em>Password-protected login. 3 wrong passwords lock that IP until the server is restarted.</em>
</div>

## Features

| Feature | Details |
| --- | --- |
| Automatic pings | Every site is pinged on its own schedule (default every 5 minutes, Render spins down after ~15) |
| Name & interval per site | When adding a site, give it your own name and choose its ping interval (1–60 minutes) |
| Instant first check | A site is pinged the moment you add it, and all sites are pinged on dashboard startup |
| Live status per site | Up/Down badge, HTTP status code, response time, error message if down |
| Last & next ping | Exact times plus a live “x ago” / countdown that updates every second |
| Manual controls | **Ping now** and **Delete** on every card |
| Password protection | Single admin password from `.env`, HttpOnly session cookie |
| Lockout | 3 wrong passwords lock that IP **until the server is restarted** — no timed auto-unlock |
| Fresh start security | Restarting the server forces a new login and clears lockouts |
| Zero dependencies | Plain Node.js — no `npm install` needed, nothing to build |
| Persistent | Your site list is saved in `sites.json` and survives restarts |

## How it works

```
┌────────────────────────────┐      GET on each schedule     ┌─────────────────────────────┐
│  Keep Render Alive         │  ───────────────────────────► │  your-app.onrender.com      │
│  (dashboard on your VPS /  │                               │  (stays awake because it     │
│   panel / Render)          │  ◄─────────────────────────── │   keeps receiving requests)  │
└────────────────────────────┘        any HTTP response = up └─────────────────────────────┘
```

- Any HTTP response (even a redirect or 404 from your app) means the site is awake → **Up**
- Network errors and 10-second timeouts → **Down**, with the error shown on the card
- Redirects are followed, like a real browser visit

## Deploy

Pick whichever fits you — the app is the same single `server.js` everywhere.

### Option 1 — Render

One click (uses the included [`render.yaml`](render.yaml) blueprint):

<div align="center">
<a href="https://render.com/deploy?repo=https://github.com/4sudosu/keep-render-alive"><img src="https://render.com/images/deploy-to-render-button.svg" alt="Deploy to Render"></a>
</div>

Manual way:

1. Push this repo to your GitHub (or fork it).
2. In [Render](https://dashboard.render.com) → **New + → Web Service** → connect this repo.
3. Build command: `npm install` · Start command: `node server.js`
4. Add env var **`ADMIN_PASSWORD`** with a strong password (see [Configuration](#configuration)).
5. Create — open your `*.onrender.com` URL, log in, add your sites.

> **Important:** if the dashboard itself runs on a Render **free** plan, it sleeps when idle and pings pause until it wakes. For always-on pinging use a paid always-on instance for the dashboard, or host it on a VPS/panel (options below) and ping your free Render sites from there.

### Option 2 — VPS

On any Linux VPS with Node.js 18+ (an Ubuntu/Debian example):

```bash
# 1. Install Node.js 20 (skip if already installed)
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs

# 2. Get the app
git clone https://github.com/4sudosu/keep-render-alive.git
cd keep-render-alive

# 3. Configure
cp .env.example .env
nano .env        # set a strong ADMIN_PASSWORD (PORT=3000 is fine)

# 4. Try it
node server.js   # open http://YOUR_VPS_IP:3000
```

Keep it running 24/7 with PM2 (recommended):

```bash
sudo npm install -g pm2
pm2 start server.js --name keep-render-alive
pm2 save
pm2 startup      # run the command it prints, then: pm2 save
```

Let the firewall through (`sudo ufw allow 3000` if you use UFW) and, for HTTPS, put it behind a reverse proxy — e.g. Caddy (`example.com { reverse_proxy 127.0.0.1:3000 }`, HTTPS is automatic) or nginx.

### Option 3 — Pterodactyl Panel

1. Create a server with the **Node.js egg**, allocate a port, and start it once so the files/folders exist.
2. Upload the project files (`server.js`, `package.json`, `.env`, `README.md`, `assets/`) into the server directory — or `git clone` this repo in the panel's terminal/files if your egg allows it. **No install step is needed.**
3. Edit `.env` in the panel's file manager: set a strong `ADMIN_PASSWORD`. Leave `PORT` alone — the app automatically uses the panel-assigned `SERVER_PORT` from your allocation.
4. Set the startup command to `node server.js`, then start the server.
5. Open your server's allocated URL/port, log in, and add your Render links.

### Option 4 — Local

```bash
git clone https://github.com/4sudosu/keep-render-alive.git
cd keep-render-alive
cp .env.example .env    # Windows: copy .env.example .env   — then edit ADMIN_PASSWORD
npm start               # or: node server.js
# Open http://localhost:3000
```

## Configuration

All settings live in `.env` (see [`.env.example`](.env.example)):

| Variable | Default | Description |
| --- | --- | --- |
| `ADMIN_PASSWORD` | `admin` ⚠️ | Dashboard password. **Always change this** — the server warns you if it is unset |
| `PORT` | `3000` | Port to listen on. On Pterodactyl the allocated `SERVER_PORT` is used automatically |
| `PING_INTERVAL_MINUTES` | `5` | Default ping interval (minutes, 1–60) for **new** sites. Each site keeps the interval set when it was added |

Where to set them: `.env` file on VPS/panel/local · **Environment** tab on Render.

## Usage

1. **Log in** with your admin password.
   - 3 wrong attempts from the same IP → that IP is locked **until the server is restarted** (the correct password is refused until then — there is no timed unlock).
   - Every server restart logs everyone out and clears all lockouts — a fresh login is always required after a restart, and restarting is the only way a locked IP gets back in.
2. **Add a website** — give it a **name** (optional; defaults to the host name), paste the Render URL (with or without `https://`), and set its **ping interval** in minutes (1–60, defaults to `PING_INTERVAL_MINUTES`). Hit *Add website* — duplicates are rejected.
3. **Read the card** — your name for the site, status badge, HTTP code, response time, its **Interval**, **Last ping** (“0s ago”, “3m ago”…) and **Next ping** (countdown to the next automatic ping).
4. **Ping now** anytime, or **Delete** a site you no longer need.

Your list is stored in `sites.json` next to `server.js` (created automatically). Back this file up if you move hosts — that's the only state besides `.env`.

**Forgot the password?** Edit `ADMIN_PASSWORD` in `.env`, restart the server, log in.

## Security

- Always use a long, unique `ADMIN_PASSWORD`, and serve the dashboard over **HTTPS** (panel domain, Render URL, or a reverse proxy) so the password and session cookie stay encrypted. Cookies automatically get the `Secure` flag behind HTTPS.
- Lockout is **per IP** and lasts **until the server is restarted**, so an attacker can't lock you out of your own dashboard from a different IP, and can't brute-force through the lock either — even the correct password is refused while locked. Behind a trusted reverse proxy, the first `X-Forwarded-For` IP is used — only trust this if your proxy strips client-supplied headers.
- `.env` and `sites.json` are gitignored — never commit them. The public repo contains no secrets.
- There is a single admin account by design; share the password only with people you trust with the dashboard.

## Project structure

```
.
├── server.js       # the whole app: server, scheduler, login, dashboard UI
├── test.js         # self-check: login, lockout, restart unlock, add/ping/delete
├── package.json    # scripts: npm start · npm test (no dependencies)
├── render.yaml     # Render blueprint for one-click deploy
├── .env.example    # config template — copy to .env
├── assets/         # logo + screenshots used in this README
└── sites.json      # your websites (auto-created at runtime, gitignored)
```

## Development

```bash
npm start   # node server.js
npm test    # boots the real server and runs all self-checks
```

Requires Node.js 18+. No build step, no bundler, no dependencies to audit.

## FAQ / Troubleshooting

**A site shows “Down” but works in my browser**
Check the URL is the exact address (including any path), and that the site responds within 10 seconds including its cold start. Note that a down site that wakes up mid-ping may show the error once — the next scheduled ping will flip it back to Up.

**My Render sites still sleep when the dashboard is on Render free**
That is Render putting the *dashboard itself* to sleep. Use an always-on plan for the dashboard, or host the dashboard on a VPS/panel and let it ping your free sites — that is the recommended setup.

**The panel server shows a different port than my `.env`**
By design: on Pterodactyl the allocated port (`SERVER_PORT`) wins over `PORT` in `.env`, so the panel can route traffic to the app. On a VPS, set `PORT` in `.env` as usual.

**I'm locked out after wrong passwords**
Restart the server (stop/start in your panel, or restart the process on a VPS). Lockouts are kept only in memory and last until that restart, by design — you'll need to log in again afterwards, which is the point.

**Two sites, same URL**
Duplicates are rejected with a message. Edit the URL by deleting and re-adding the site.

## Contributing

Issues and pull requests are welcome. Please run `npm test` before submitting changes, and keep the zero-dependency rule — if it needs a package, it probably belongs in a discussion first.

## License

MIT — see [LICENSE](LICENSE). Use it, fork it, host it anywhere.

<div align="center">

[![Star this repo](https://img.shields.io/github/stars/4sudosu/keep-render-alive?style=for-the-badge&logo=github)](https://github.com/4sudosu/keep-render-alive)

[Back to top ↑](#keep-render-alive)

</div>
