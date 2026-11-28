# Deploying EstatePal API on Vercel

## What changed vs. the Render version

| Area | Before | Now |
|---|---|---|
| Entry | `server.js` started an HTTP + Socket.IO server | `src/app.js` exports the Express app (Vercel runs it per request). `src/server.js` only listens locally |
| Realtime | Socket.IO (needs a persistent server) | **Supabase Realtime Broadcast**: API publishes over HTTPS, app subscribes directly |
| Background work | Fire-and-forget promises | Tracked with Vercel `waitUntil`, so pushes/broadcasts finish after the response |
| Image upload | Base64 inside JSON (up to 12 MB) | Direct-to-Cloudinary signed upload (`POST /uploads/sign`); Vercel caps bodies at 4.5 MB |
| Startup checks | Ran on boot, including a Cloudinary upload | `GET /health/deep` (protected) and `npm run check` |
| Postgres | Pool created at boot | Not needed at runtime (API uses Supabase REST). `DATABASE_URL` is optional |
| Listeners | Registered by `server.js` | Registered once in `app.js` (idempotent), so no duplicate notifications |

## 1. Deploy

1. Push this folder to your GitHub repo (`.env` is git-ignored).
2. Vercel → Project → **Settings → Environment Variables**: add everything from `.env.example`.
   Required: `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_ANON_KEY`, `REALTIME_SECRET`,
   `CLOUDINARY_*`, an email key (`BREVO_API_KEY` or `RESEND_API_KEY`) + `EMAIL_FROM`, `ADMIN_PHONES`.
   Do **not** set `DEV_OTP` / `DEV_EMAIL_OTP`.
3. Push → Vercel redeploys. Open `https://<your-project>.vercel.app/` → `{"ok":true,...}`.
4. Set `HEALTH_KEY`, redeploy, then verify everything is wired:

   ```bash
   curl -H "x-health-key: YOUR_HEALTH_KEY" https://<your-project>.vercel.app/health/deep
   ```
   You want `"ok": true` with supabase, realtime, cloudinary and email all `ok`.

## 2. Performance settings (Vercel dashboard)

- **Settings → Functions → Function Region**: pick the region closest to your **Supabase** project
  (each API call makes several Supabase queries; distance adds up). Default is `iad1`.
- Keep **Fluid Compute** enabled (it is by default).
- Production domain must be public. Don't enable "Vercel Authentication" on production or the app gets 401s.

## 3. Supabase Realtime

Broadcast works out of the box. If events don't arrive, check Supabase → **Realtime → Settings** and make
sure public access to channels is allowed. Free-tier limits on concurrent connections and monthly messages
apply (check the current numbers in your Supabase plan page).

Private rooms (`usr_…`, `adm_…`) use HMAC-derived channel names that the app only learns from the
authenticated `GET /realtime/config`. Payloads contain ids/status only.

## 4. Update the mobile app (required before the Play Store build)

1. **API URL**: set `extra.apiUrl` in `app.json` to your Vercel URL.
2. **Realtime**: replace the Socket.IO client with `client/realtime.js` (same event names; see the header comment).
3. **Photos**: replace base64 uploads with `client/uploadImage.js`, and send the returned https URLs
   to the existing endpoints (`POST /listings`, `PATCH /me/profile`, `POST /verification`, `/auth/*` avatar).
   Without this, listings with several photos will be rejected by Vercel (413).
4. Rebuild the app (EAS) since `apiUrl` is baked into the build.

## Known limits

- Realtime is fire-and-forget: events missed while the app was offline/backgrounded are not replayed.
  The client calls your `onReconnect` handler so you can refetch (`queryClient.invalidateQueries()`).
- Rate limits (`express-rate-limit`) are per serverless instance, not global.
- `allTokens()` (push to all users on a new listing) reads up to Supabase's default 1000 rows per query.
  Fine for launch; paginate it once you pass ~1000 devices.
