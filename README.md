# EstatePal Backend

Modular **Node.js + Express** API for the EstatePal land & sugarcane marketplace.

- **Database / Auth storage:** Supabase (Postgres)
- **Media:** Cloudinary
- **Realtime:** Supabase Realtime Broadcast (works on serverless; replaces Socket.IO)
- **Signals:** in-process event bus → realtime broadcast + push
- **Push:** Expo Push API
- **Host:** Vercel (see `docs/VERCEL_DEPLOY.md`); also runs on any Node host (`npm start`)

---

## Architecture

```
src/
  config/          env & constants
  db/              Supabase client (service role)
  events/          bus + listeners (signals → push/ws)
  middleware/      auth, validate, errors
  modules/
    auth/          OTP login, sessions
    listings/      CRUD, search, likes, similar
    connections/   contact unlock requests
    payments/      proof submit + verify
    devices/       push token registry
    users/         /me/* routes
    admin/         full admin controls
  services/        push, realtime, cloudinary, email, diagnostics
  modules/realtime GET /realtime/config (channels for the app)
  modules/uploads  POST /uploads/sign (direct-to-Cloudinary uploads)
  modules/health   /health, /health/deep
  utils/           mappers, money, crypto
  app.js           Express app (default export = app; Vercel entry)
  server.js        local dev listener (no-op on Vercel)
sql/schema.sql     Postgres schema
```

### Event signals (examples)

| Event | Side effects |
|--------|----------------|
| `listing.approved` | Push **all users** with public listing data + realtime `listing:published` + seller “live” push |
| `listing.rejected` | Seller push + realtime |
| `connection.requested` | Seller push + realtime |
| `connection.unlocked` | Buyer push + realtime |
| `payment.proof_submitted` | Admin push + realtime |
| `listing.liked` | Seller push |

---

## Setup

### 1. Supabase

1. Create a project at [supabase.com](https://supabase.com)
2. SQL Editor → run **`sql/schema.sql`**
3. Project Settings → API → copy **URL** and **service_role** key

### 2. Cloudinary

Create a free account → Dashboard → copy cloud name, API key, secret.

### 3. Environment

```bash
cp .env.example .env
# fill SUPABASE_*, REALTIME_SECRET, CLOUDINARY_*, ADMIN_PHONES, email key
```

`ADMIN_PHONES` = E.164 numbers that become `role=admin` on first OTP login.

### 4. Run locally

```bash
npm install
npm run dev
# → http://localhost:4000/health
```

Dev OTP is printed to the console (or set `DEV_OTP=123456`).

### 5. Vercel

Full walkthrough: **`docs/VERCEL_DEPLOY.md`**. Short version: import the repo, add the
env vars from `.env.example`, deploy, then open `/health`.

---

## API (matches mobile app)

| Method | Path | Auth | Notes |
|--------|------|------|--------|
| POST | `/auth/otp` | — | `{ phone }` |
| POST | `/auth/verify` | — | `{ phone, code, acceptedTerms }` → `{ token, user }` |
| GET | `/me` | Bearer | Current user |
| GET | `/listings` | optional | filters: district, category, transactionType, q, sort, cursor |
| GET | `/listings/:id` | optional | increments views |
| GET | `/listings/:id/similar` | optional | |
| POST | `/listings` | yes | create (AWAITING_PAYMENT) |
| POST | `/listings/:id/like` | yes | toggle save |
| GET | `/me/listings` | yes | seller listings + views |
| GET | `/me/saved` | yes | |
| POST | `/connections` | yes | `{ listingId }` |
| GET | `/me/connections` | yes | sent requests |
| GET | `/me/connections/received` | yes | `?listingId=` |
| POST | `/payments/proof` | yes | `{ referenceCode, transactionId, payerPhone? }` |
| POST | `/devices` | yes | `{ pushToken, platform }` |

### Admin (`role=admin`)

| Method | Path |
|--------|------|
| GET | `/admin/dashboard` |
| GET | `/admin/proofs` |
| POST | `/admin/proofs/:id/review` | `{ approve, note? }` |
| GET | `/admin/listings?status=&q=` |
| POST | `/admin/listings/:id/approve` |
| POST | `/admin/listings/:id/reject` | `{ reason? }` |
| GET | `/admin/users` |
| POST | `/admin/users/:id/role` | `{ role }` |
| POST | `/admin/users/:id/identity` | `{ status }` |

**Ownership** is stripped from public listing payloads until the buyer’s connection is `UNLOCKED` (same rule as the app).

---

## Realtime (Supabase Broadcast)

Serverless functions can't hold WebSocket connections, so the API publishes tiny signals
to Supabase Realtime over HTTPS and the app subscribes directly.

```
GET /realtime/config   (Bearer)  → { url, anonKey, channels: { public, user, admin? }, events }
channels: pub (everyone) · usr_<hmac> (this user) · adm_<hmac> (admins) · lst_<listingId>
events:   listing:published, listing:updated            (public)
          identity:status, listing:status, connection:new,
          connection:unlocked, payment:verified         (user)
          identity:pending, listing:created, payment:proof   (admin)
```

Payloads are signals only (ids/status). The app reacts by re-fetching via the normal
authenticated API. The Expo app subscribes in `src/services/realtime.ts`.

---

## Image uploads (direct to Cloudinary)

Vercel rejects request bodies over 4.5 MB. Use `POST /uploads/sign` → upload the photo
straight to Cloudinary → send the returned https URL to the usual endpoints. The Expo app
implements this in `src/api/upload.ts`.

---

## Frontend switch

In the Expo app `src/config/index.ts`:

```ts
export const MOCK = false;
```

In `app.json` → `extra.apiUrl`:

```json
"apiUrl": "https://estatepal-backend.vercel.app"
```

---

## SMS in production

`auth/service.js` logs OTP in non-production. Plug in Africa’s Talking / Twilio in `requestOtp` before go-live.

---

## License

Private — EstatePal.
"# estatepal_backend" 
