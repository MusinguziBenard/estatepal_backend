# EstatePal Backend v5 — Engagement & Push Notifications

**Production-safe additive update.** Run the SQL migration first, then deploy the code.

## 1. Database migration (run in Supabase SQL editor)

```
sql/migration_v5_engagement.sql
```

This adds:
- `UNAVAILABLE` status + `unavailable_at` / `unavailable_reason` / `unavailable_by` on listings
- `last_owner_edit_at`, `interests_count`
- `chat_threads` + `chat_messages` (in-app chat after unlock)
- `listing_interests` (soft interest without unlock)
- `push_log` (dedupe helper)

## 2. New / changed API surface

### Listings
| Method | Path | Auth | Purpose |
|--------|------|------|---------|
| POST | `/listings/:id/mark-unavailable` | owner | Mark SOLD / LEASED / OTHER → leaves feed, closes chats |
| PATCH | `/listings/:id` | owner | Edit within **2 hours** of posting |
| POST | `/listings/:id/interest` | user | Soft “I’m interested” → push to seller |
| GET | `/listings/:id` | optional | Now emits view event (throttled push to seller) |
| GET | `/listings` | optional | Excludes unavailable listings |

### Chat (new)
| Method | Path | Auth | Purpose |
|--------|------|------|---------|
| GET | `/chat/threads` | user | My open/closed threads |
| POST | `/chat/open` | user | `{ connectionId }` → open or create thread |
| GET | `/chat/threads/:id/messages` | participant | History + mark read |
| POST | `/chat/threads/:id/messages` | participant | Send message (push to other side) |

Chat only works when connection status is `UNLOCKED` and listing is not unavailable.  
Marking a listing unavailable **permanently closes** its chats (only admin can reopen the listing).

### Admin
| Method | Path | Purpose |
|--------|------|---------|
| POST | `/admin/listings/remind` | Broadcast “still available” to all users |
| POST | `/admin/listings/:id/remind` | Same for one listing |
| POST | `/admin/listings/:id/reopen` | Admin-only reopen after unavailable |

### Public
| Method | Path | Purpose |
|--------|------|---------|
| GET | `/health/app-config` | Support numbers + soft labels for the app |

Support contacts (configurable via env):
- Call: `+256393103667`
- WhatsApp: `0763313707`
- Label: “Verify with admin”

## 3. Push notification strategy (major engagement channel)

| Event | Audience | Example copy |
|-------|----------|--------------|
| Listing created | **All users** | “New land coming soon · Mukono — under review” |
| Proof submitted | Admins + soft public teaser | “Property verification in progress” |
| Listing approved / published | **All users** + seller | “New sugarcane available · Jinja” |
| Like | Seller (deduped) | “Someone saved your listing ❤️” |
| View | Seller (3h dedupe per viewer) | “Someone is viewing your property 👀” |
| Interest | Seller + occasional social proof | “Buyer interest 🔥” |
| Connection unlocked | Buyer + seller | “You can now chat with the seller inside the app” |
| Chat message | Recipient | Sender name + preview |
| Mark unavailable | Seller + chat participants | “Chat closed” |
| Admin reminder | **All users** | “Still available · land in …” |

Copy intentionally avoids payment/money language (Play / store friendly).  
Uses “admin verify”, “verification complete”, “Verify with admin”.

`notifications_enabled` on users is respected. Tokens come from `devices` + legacy `users.push_tokens`.

## 4. Policy notes

- Owners **must** mark items unavailable when sold/leased so sold-out properties do not stay in the feed.
- Once unavailable, **only admin** can reopen.
- Owner edit window: **2 hours** from `created_at`.
- Connection “approval” remains admin verification of payment proof (existing flow). Frontend should label the flow **“Verify with admin”**, not “Connect with admin”.

## 5. Deploy order (production)

1. Run `migration_v5_engagement.sql` in Supabase.
2. Deploy this backend (Vercel or current host).
3. Smoke-test:
   - Create listing → expect mass push teaser
   - Approve listing → expect mass “published” push
   - Like / view / interest → seller pushes
   - Unlock connection → open `/chat/open` → send message
   - Owner `mark-unavailable` → listing disappears, chat closes
4. Then ship frontend updates (skeletons, wording, chat UI, mark unavailable, 2h edit).

## 6. Env (optional)

```
SUPPORT_CALL=+256393103667
SUPPORT_WHATSAPP=0763313707
```
