# Hermes — Comet Developer Portal

Static, zero-build admin dashboard for managing Comet user access, timed subscriptions, pre-approved email invites, device sessions, co-developer admins, and paywall settings via Firebase.

Directly matches [`../firestore.rules`](../firestore.rules) and [`../firebase-blueprint.json`](../firebase-blueprint.json).

## Features

- **Overview** — live KPI cards (Total, Active, Pending, Expiring ≤ 3 days, Expired, Revoked, Open Invites, Team), distribution bars, pending approval queue, expiring soon list, and recent updates.
- **Users** — real-time search (name, email, UID, device, notes), status filters, sorting, **CSV export**, bulk approve/revoke, and a slide-over **User Inspector Drawer**.
- **Grant / Extend Access** — presets (`1 Day`, `7 Days`, `30 Days`, `90 Days`, `1 Year`, `Lifetime`), custom duration (minutes/hours/days/months), exact expiration date/time, and **extend from remaining time** toggle.
- **Device Session Control** — view bound device name/ID and force-logout / reset active device session.
- **Pre-Approved Invites** — create/delete email-keyed passes (timed, fixed date, or lifetime) redeemed automatically on first sign-in.
- **Team** — view primary developer and add/remove co-developer admins under `/admins/{uid}`.
- **Paywall Settings** — toggle `paywallEnabled` and edit headline, plan label, instructions, and contact info with live character limits and a live mobile preview.

## Admin shortcuts & time management

- **One-click time changes** — `+7d` / `+30d` buttons on every row, plus a `⋯` menu with Add 1/7/30/90 days, Remove 1/7 days, exact date, Make lifetime, Reset device, Copy email/UID, Revoke, Delete. Adding to an *expired* pass restarts the clock from now; removing time that would expire the pass immediately is blocked (use Revoke).
- **Extend everyone…** — add or remove hours/days for a whole group (all active, only expiring, only expired, current filter, or selection). Lifetime, pending and revoked users are never touched.
- **Bulk bar** — `+1d / +7d / +30d`, grant, revoke, copy emails, reset device sessions, delete; "Select all N matching" across pages.
- **Pagination** (25 / 50 / 100 per page), "Longest remaining" sort, and a per-row expiry progress meter.
- **Overview charts** — new sign-ups (14 days) and expiry forecast (next 14 days), plus a "Your Recent Actions" log (stored in this browser only).
- **Multi-invite** — paste many emails (one per line or comma separated) to create invites in one go.
- **Quick Jump** — `Ctrl/⌘ + K` to jump to any user, tab or action; `/` focuses user search.
- **Light / dark theme** toggle, new-request toast + `(N)` pending count in the browser tab title, and an unsaved-paywall-changes warning.

All new writes reuse the exact same Firestore fields as the existing Grant / Revoke / Reset actions, so no `firestore.rules` changes are required.

## Hosting on GitHub Pages

1. **Enable GitHub Pages**
   - Repo **Settings → Pages → Build and deployment → Source: GitHub Actions**.
2. **Deploy**
   - The included workflow [`.github/workflows/hermes-pages.yml`](../.github/workflows/hermes-pages.yml) deploys `./hermes` whenever files in `hermes/` change on `main` (or run it manually from **Actions → Deploy Hermes Portal to GitHub Pages**).
3. **Provide your Firebase Web App config** (pick one option):
   - **Option A — In-browser setup (no repo secrets needed):** Open your Pages URL and paste the JSON/JS snippet from **Firebase Console → Project settings → Your apps → Web app (`</>`)**. Saved in browser `localStorage`.
   - **Option B — Edit `hermes/config.js`:** Fill in `window.HERMES_CONFIG.firebase` directly before pushing.
   - **Option C — GitHub Secret:** Add a repository secret named `HERMES_FIREBASE_CONFIG_JSON` containing your Firebase Web config JSON; the Pages workflow injects it automatically into `_site/config.js`.
4. **Authorize your GitHub Pages domain in Firebase Auth**
   - **Firebase Console → Authentication → Settings → Authorized domains** → add `<your-username>.github.io` (without `https://` or path).
5. **Sign in as an Admin**
   - Sign in with the verified primary developer account (`teamkelp@proton.me`) or any UID listed in `/admins/{uid}`.

## Local Preview

Since `app.js` uses ES modules, serve the folder over HTTP:

```powershell
python -m http.server 8080 --directory hermes
```

Then open `http://localhost:8080` (make sure `localhost` is in Firebase Auth Authorized Domains).

## Security Notes

- Firebase Web App config values are public client identifiers — access control is strictly enforced by `firestore.rules` (`isAdmin()` checks verified `teamkelp@proton.me` or `/admins/{uid}`).
- All user-supplied strings are rendered safely via DOM text nodes to prevent XSS.
- Exported CSV cells neutralize leading formula characters (`=`, `+`, `-`, `@`).
