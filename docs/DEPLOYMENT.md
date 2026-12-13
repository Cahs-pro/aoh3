# GitHub & deployment

> Not executed in the authoring sandbox (no network/GitHub access). Standard git/GitHub flows; adjust names.

## 1. Put the project on GitHub

```bash
cd aoh3-cloud-emulator
git init -b main
git add .
git commit -m "AoH3 Cloud Emulator"
# create an empty repo on github.com (no README), then:
git remote add origin https://github.com/<you>/aoh3-cloud-emulator.git
git push -u origin main
```
Generate and commit the lockfile first: `npm --prefix backend install` creates `backend/package-lock.json`.

## 2. Where each part can live

| Part | Free option | Caveat |
|---|---|---|
| Frontend (static) | GitHub Pages or Vercel | Static only; needs a reachable backend URL over **HTTPS/WSS** (browsers block `http://` API calls from an `https://` page) |
| Backend API + WebSocket | Your own computer, or a free Node host | Free tiers sleep, restart and drop in-memory sessions |
| Android emulator | **Your own computer with KVM** | As far as I know, free hosting tiers do not offer nested virtualization or `/dev/kvm`; verify before relying on any. Without it the emulator is too slow |

So the zero-budget path is **local mode**: run backend + emulator on your PC and open `http://localhost:3000`. To let a phone on your network use it, set `HOST=0.0.0.0`, set `ACCESS_CODE`, and use `http://<pc-ip>:3000`. A tunnel service can expose it over HTTPS; read its free-tier terms and keep `ACCESS_CODE` on.

## 3. Frontend on GitHub Pages

Pages serves a branch folder or a workflow artifact. Simplest is a workflow that publishes `frontend/`:

```yaml
# .github/workflows/pages.yml
name: Deploy frontend
on: { push: { branches: [main] } }
permissions: { contents: read, pages: write, id-token: write }
jobs:
  deploy:
    runs-on: ubuntu-latest
    environment: { name: github-pages, url: "${{ steps.d.outputs.page_url }}" }
    steps:
      - uses: actions/checkout@v4
      - uses: actions/upload-pages-artifact@v3
        with: { path: frontend }
      - id: d
        uses: actions/deploy-pages@v4
```
Enable Settings → Pages → Source: GitHub Actions. Then set in `frontend/config.js`:
```js
window.AOH3_CONFIG = { API_BASE: "https://your-backend.example.com" };
```
and on the backend: `ALLOWED_ORIGINS=https://<you>.github.io`, `SERVE_FRONTEND=false`.

## 4. Frontend on Vercel

Import the repo, **Root Directory = `frontend`**, Framework = Other, no build command, output = `.`. Same `config.js` and `ALLOWED_ORIGINS` as above.

## 5. Backend with Docker

```bash
cp .env.example .env     # set SESSION_SECRET and ACCESS_CODE
docker compose up --build
```
Put a TLS reverse proxy (Caddy/nginx) in front for public use, forward WebSocket upgrades on `/ws`, and set `TRUST_PROXY=1`.
