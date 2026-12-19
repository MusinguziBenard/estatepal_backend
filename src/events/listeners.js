/**
 * Wire domain events → realtime broadcasts + push notifications.
 * Registered once per process via registerListeners() (idempotent).
 *
 * Push is the primary marketing & engagement channel.
 * Copy deliberately avoids payment language ("admin verify", "verification", etc.).
 * Broadcasts go to ALL opted-in users for high-visibility events (new listings).
 */
const { on, EVENTS } = require('./bus');
const { notify } = require('../services/push');

function firstImageUrl(images) {
  if (!Array.isArray(images) || !images.length) return undefined;
  const first = images[0];
  if (typeof first === 'string' && /^https?:\/\//i.test(first)) return first;
  if (first && typeof first === 'object') {
    const u = first.url || first.secure_url || first.src;
    if (typeof u === 'string' && /^https?:\/\//i.test(u)) return u;
  }
  return undefined;
}

async function listingCover(listingId, listingObj) {
  const fromObj = firstImageUrl(listingObj?.images);
  if (fromObj) return fromObj;
  if (!listingId) return undefined;
  try {
    const { data } = await supabase.from('listings').select('images, title').eq('id', listingId).maybeSingle();
    return firstImageUrl(data?.images);
  } catch {
    return undefined;
  }
}


const { tokensForUsers, allTokens, adminUserIds } = require('../services/tokens');
const { publish } = require('../services/realtime');
const { supabase } = require('../db/supabase');

/**
 * Realtime signal. Always called BEFORE any push/DB work in a listener so a slow or
 * failing push can never delay or drop the live update. Never throws.
 */
function broadcast(room, event, data) {
  try {
    publish(room, event, data);
  } catch (err) {
    console.warn('[realtime] publish failed', err?.message || err);
  }
}

/** Same signal to several user channels (skips empty ids, de-duplicates). */
function broadcastUsers(ids, event, data) {
  [...new Set((ids || []).filter(Boolean))].forEach((id) => broadcast(`user:${id}`, event, data));
}

/** Best-effort dedupe: skip if same event_key was pushed in the last `minutes`. */
async function recentlyPushed(eventKey, minutes = 30) {
  try {
    const since = new Date(Date.now() - minutes * 60 * 1000).toISOString();
    const { data } = await supabase
      .from('push_log')
      .select('id')
      .eq('event_key', eventKey)
      .gte('created_at', since)
      .limit(1);
    return (data || []).length > 0;
  } catch {
    return false;
  }
}

async function logPush(eventKey, userId = null) {
  try {
    await supabase.from('push_log').insert({ event_key: eventKey, user_id: userId });
  } catch {
    /* ignore */
  }
}

function categoryLabel(cat) {
  if (cat === 'SUGARCANE_PLANTATION') return 'sugarcane plantation';
  if (cat === 'LAND') return 'land';
  return 'property';
}

function shortDistrict(d) {
  return d ? String(d).trim() : 'Uganda';
}

let registered = false;

function registerListeners() {
  if (registered) return;
  registered = true;

  // ── Auth / profile lifecycle ──
  on(EVENTS.USER_SIGNED_UP, async (e) => {
    if (!e.userId) return;
    const tokens = await tokensForUsers([e.userId]);
    await notify(tokens, {
      title: `Welcome to EstatePal${e.name ? ', ' + e.name.split(' ')[0] : ''} 👋`,
      body: 'Browse land & sugarcane listings, or list your own in minutes.',
      data: { type: 'WELCOME' },
    });
  });

  on(EVENTS.EMAIL_VERIFIED, async (e) => {
    if (!e.userId) return;
    const tokens = await tokensForUsers([e.userId]);
    await notify(tokens, {
      title: 'Email verified ✅',
      body: 'Your email address is now confirmed.',
      data: { type: 'EMAIL_VERIFIED' },
    });
  });

  on(EVENTS.PHONE_VERIFIED, async (e) => {
    if (!e.userId) return;
    const tokens = await tokensForUsers([e.userId]);
    await notify(tokens, {
      title: 'Phone number verified ✅',
      body: 'Your phone number is now confirmed.',
      data: { type: 'PHONE_VERIFIED' },
    });
  });

  on(EVENTS.IDENTITY_SUBMITTED, async (e) => {
    broadcast('admin', 'identity:pending', { userId: e.userId });
    const admins = await adminUserIds();
    const tokens = await tokensForUsers(admins);
    await notify(tokens, {
      title: 'New ID verification pending',
      body: 'A user submitted an ID photo for review.',
      data: { type: 'IDENTITY_PENDING', userId: e.userId },
    });
  });

  on(EVENTS.IDENTITY_VERIFIED, async (e) => {
    if (!e.userId) return;
    broadcast(`user:${e.userId}`, 'identity:status', { status: 'VERIFIED' });
    const tokens = await tokensForUsers([e.userId]);
    await notify(tokens, {
      title: 'Identity verified ✅',
      body: 'You can now list properties and unlock seller contacts.',
      data: { type: 'IDENTITY_VERIFIED' },
    });
  });

  on(EVENTS.IDENTITY_REJECTED, async (e) => {
    if (!e.userId) return;
    broadcast(`user:${e.userId}`, 'identity:status', { status: 'REJECTED' });
    const tokens = await tokensForUsers([e.userId]);
    await notify(tokens, {
      title: 'Identity verification update',
      body: e.reason || 'Please re-submit a clearer ID photo.',
      data: { type: 'IDENTITY_REJECTED' },
    });
  });

  // ── Listings — MASSIVE engagement pushes ──

  // New listing created (still awaiting verification) → tell everyone to get ready
  on(EVENTS.LISTING_CREATED, async (e) => {
    const listing = e.listing || {};
    const cat = categoryLabel(listing.category);
    const district = shortDistrict(listing.district);
    const key = `listing.created:${listing.id || e.listingId}`;

    broadcast('public', 'listing:created', { listingId: listing.id || e.listingId, district });
    broadcastUsers([e.sellerId], 'listing:status', { listingId: listing.id || e.listingId, status: 'PENDING' });

    // Notify seller
    if (e.sellerId) {
      const tokens = await tokensForUsers([e.sellerId]);
      await notify(tokens, {
        title: 'Listing received',
        body: 'Your property is being prepared. Complete verification with admin to go live.',
        data: { type: 'LISTING_CREATED', listingId: listing.id || e.listingId },
      });
    }

    // Broadcast to ALL users — teaser so they stay engaged
    if (!(await recentlyPushed(key, 5))) {
      const cover = await listingCover(listing.id || e.listingId, listing);
      const all = await allTokens();
      await notify(all, {
        title: `New ${cat} coming soon 📍 ${district}`,
        body: 'A property is under review. Stay ready — it may appear on the feed shortly.',
        data: { type: 'LISTING_TEASER', listingId: listing.id || e.listingId, district },
        imageUrl: cover,
      });
      await logPush(key);
    }
  });

  on(EVENTS.LISTING_PROOF_SUBMITTED, async (e) => {
    broadcast('admin', 'payment:proof', { kind: 'LISTING', reference: e.reference });
    broadcastUsers([e.userId, e.sellerId], 'listing:status', { listingId: e.listingId, status: 'PROOF_SUBMITTED' });
    const admins = await adminUserIds();
    const tokens = await tokensForUsers(admins);
    await notify(tokens, {
      title: 'Listing verification pending',
      body: `Ref ${e.reference || ''} — review needed.`,
      data: { type: 'LISTING_PROOF', listingId: e.listingId },
    });

    // Optional: soft public teaser again
    if (e.listingId) {
      const key = `listing.proof:${e.listingId}`;
      if (!(await recentlyPushed(key, 60))) {
        const all = await allTokens();
        await notify(all, {
          title: 'Property verification in progress',
          body: 'Another listing is being reviewed by admin. Keep watching the feed.',
          data: { type: 'LISTING_TEASER', listingId: e.listingId },
        });
        await logPush(key);
      }
    }
  });

  on(EVENTS.LISTING_UNDER_REVIEW, async (e) => {
    const listing = e.listing || {};
    const cat = categoryLabel(listing.category);
    const district = shortDistrict(listing.district);
    broadcast('public', 'listing:under_review', { listingId: listing.id || e.listingId });
    broadcastUsers([e.sellerId], 'listing:status', { listingId: listing.id || e.listingId, status: 'UNDER_REVIEW' });
    const cover = await listingCover(listing.id || e.listingId, listing);
    const all = await allTokens();
    await notify(all, {
      title: `${cat} under review · ${district}`,
      body: 'Admin is verifying this property. It could go live any moment — stay tuned.',
      data: { type: 'LISTING_UNDER_REVIEW', listingId: listing.id || e.listingId, district },
      imageUrl: cover,
    });
  });

  // Published → big fan-out to everyone
  on(EVENTS.LISTING_APPROVED, async (e) => {
    const listing = e.listing || {};
    const cat = categoryLabel(listing.category);
    const district = shortDistrict(listing.district);
    const title = listing.title ? String(listing.title).slice(0, 40) : cat;

    broadcast('public', 'listing:published', {
      listingId: listing.id || e.listingId,
      district,
      category: listing.category,
    });
    broadcastUsers([e.sellerId], 'listing:status', { listingId: listing.id || e.listingId, status: 'APPROVED' });

    const cover = await listingCover(listing.id || e.listingId, listing);

    // Seller
    if (e.sellerId) {
      const tokens = await tokensForUsers([e.sellerId]);
      await notify(tokens, {
        title: 'Your listing is live 🎉',
        body: `"${title}" is now visible to buyers across Uganda.`,
        data: { type: 'LISTING_PUBLISHED', listingId: listing.id || e.listingId },
        imageUrl: cover,
      });
    }

    // EVERYONE
    const all = await allTokens();
    await notify(all, {
      title: `New ${cat} available · ${district}`,
      body: `${title} — open EstatePal to view details & connect with the owner.`,
      data: {
        type: 'LISTING_PUBLISHED',
        listingId: listing.id || e.listingId,
        district,
        category: listing.category,
      },
      imageUrl: cover,
    });
  });

  on(EVENTS.LISTING_REJECTED, async (e) => {
    if (!e.sellerId) return;
    broadcastUsers([e.sellerId], 'listing:status', { listingId: e.listingId, status: 'REJECTED' });
    broadcast('public', 'listing:updated', { listingId: e.listingId });
    const tokens = await tokensForUsers([e.sellerId]);
    await notify(tokens, {
      title: 'Listing needs attention',
      body: e.reason || 'Admin could not verify this listing. Please update details and resubmit.',
      data: { type: 'LISTING_REJECTED', listingId: e.listingId },
    });
  });

  on(EVENTS.LISTING_UPDATED, async (e) => {
    broadcast('public', 'listing:updated', { listingId: e.listingId });
    broadcastUsers([e.sellerId], 'listing:updated', { listingId: e.listingId });
    if (e.sellerId && e.byOwner) {
      const tokens = await tokensForUsers([e.sellerId]);
      await notify(tokens, {
        title: 'Listing updated',
        body: 'Your changes were saved.',
        data: { type: 'LISTING_UPDATED', listingId: e.listingId },
      });
    }
  });

  // Seller engagement: likes
  on(EVENTS.LISTING_LIKED, async (e) => {
    if (!e.sellerId || e.sellerId === e.userId) return;
    broadcastUsers([e.sellerId], 'listing:updated', { listingId: e.listingId });
    const key = `listing.liked:${e.listingId}:${e.userId}`;
    if (await recentlyPushed(key, 120)) return;

    const tokens = await tokensForUsers([e.sellerId]);
    await notify(tokens, {
      title: 'Someone saved your listing ❤️',
      body: e.title ? `"${String(e.title).slice(0, 36)}" was liked` : 'A buyer liked your property',
      data: { type: 'LISTING_LIKED', listingId: e.listingId },
    });
    await logPush(key, e.sellerId);
  });

  // Seller engagement: views (throttled heavily)
  on(EVENTS.LISTING_VIEWED, async (e) => {
    if (!e.sellerId || e.sellerId === e.userId) return;
    const key = `listing.viewed:${e.listingId}:${e.userId}`;
    if (await recentlyPushed(key, 180)) return; // once per 3h per viewer

    const tokens = await tokensForUsers([e.sellerId]);
    await notify(tokens, {
      title: 'Someone is viewing your property 👀',
      body: e.title ? `"${String(e.title).slice(0, 36)}" just got a view` : 'A buyer opened your listing',
      data: { type: 'LISTING_VIEWED', listingId: e.listingId },
    });
    await logPush(key, e.sellerId);
  });

  // Soft "I'm interested"
  on(EVENTS.LISTING_INTERESTED, async (e) => {
    if (!e.sellerId || e.sellerId === e.userId) return;
    broadcastUsers([e.sellerId], 'listing:updated', { listingId: e.listingId });
    const key = `listing.interested:${e.listingId}:${e.userId}`;
    if (await recentlyPushed(key, 720)) return;

    const tokens = await tokensForUsers([e.sellerId]);
    await notify(tokens, {
      title: 'Buyer interest 🔥',
      body: e.title
        ? `Someone is interested in "${String(e.title).slice(0, 32)}"`
        : 'A buyer marked interest in your property',
      data: { type: 'LISTING_INTERESTED', listingId: e.listingId },
    });
    await logPush(key, e.sellerId);

    // Occasional public social proof (very light)
    const publicKey = `listing.interested.public:${e.listingId}`;
    if (!(await recentlyPushed(publicKey, 360))) {
      const all = await allTokens();
      await notify(all, {
        title: 'Buyers are active right now',
        body: 'Someone just showed interest in a live listing. Open the app to explore.',
        data: { type: 'SOCIAL_PROOF', listingId: e.listingId },
      });
      await logPush(publicKey);
    }
  });

  on(EVENTS.LISTING_MARKED_UNAVAILABLE, async (e) => {
    broadcast('public', 'listing:unavailable', { listingId: e.listingId });
    broadcastUsers([e.sellerId], 'listing:status', { listingId: e.listingId, status: 'UNAVAILABLE' });
    if (e.sellerId) {
      const tokens = await tokensForUsers([e.sellerId]);
      await notify(tokens, {
        title: 'Listing marked unavailable',
        body: 'It has been removed from the public feed. Chats for this item are now closed.',
        data: { type: 'LISTING_UNAVAILABLE', listingId: e.listingId },
      });
    }
  });

  // Periodic-style reminder (emitted by admin job or manual trigger)
  on(EVENTS.LISTING_REMINDER, async (e) => {
    const listing = e.listing || {};
    const listingId = listing.id || e.listingId;
    const cat = categoryLabel(listing.category);
    const district = shortDistrict(listing.district);
    const cover = await listingCover(listingId, listing);
    const all = await allTokens();
    await notify(all, {
      title: `Still available · ${cat} in ${district}`,
      body: listing.title
        ? `"${String(listing.title).slice(0, 40)}" is still on the market`
        : 'A verified property is still available. Check it before it goes.',
      data: { type: 'LISTING_REMINDER', listingId },
      imageUrl: cover,
    });
  });

  // ── Connections ──
  on(EVENTS.CONNECTION_REQUESTED, async (e) => {
    if (!e.sellerId) return;
    broadcast(`user:${e.sellerId}`, 'connection:new', {
      listingId: e.listingId,
      connectionId: e.connectionId,
    });
    broadcastUsers([e.requesterId], 'connection:updated', {
      listingId: e.listingId,
      connectionId: e.connectionId,
    });
    const tokens = await tokensForUsers([e.sellerId]);
    await notify(tokens, {
      title: 'New contact request',
      body: e.listingTitle
        ? `Someone wants to reach you about "${String(e.listingTitle).slice(0, 30)}"`
        : 'A buyer wants to unlock your contact',
      data: { type: 'CONNECTION_REQUESTED', listingId: e.listingId },
    });
  });

  on(EVENTS.CONNECTION_PROOF_SUBMITTED, async (e) => {
    broadcast('admin', 'payment:proof', { kind: 'CONNECTION', reference: e.reference });
    broadcastUsers([e.userId, e.requesterId], 'connection:updated', { listingId: e.listingId, connectionId: e.connectionId });
    const admins = await adminUserIds();
    const tokens = await tokensForUsers(admins);
    await notify(tokens, {
      title: 'Contact verification pending',
      body: `Ref ${e.reference || ''} — review needed.`,
      data: { type: 'CONNECTION_PROOF', listingId: e.listingId },
    });
  });

  on(EVENTS.CONNECTION_UNLOCKED, async (e) => {
    const payload = { listingId: e.listingId, connectionId: e.connectionId };
    if (e.requesterId) broadcast(`user:${e.requesterId}`, 'connection:unlocked', payload);
    if (e.sellerId) broadcast(`user:${e.sellerId}`, 'connection:unlocked', payload);
    broadcast('public', 'listing:updated', { listingId: e.listingId });

    const title = e.listingTitle || 'this property';
    const cover = await listingCover(e.listingId);

    if (e.requesterId) {
      const tokens = await tokensForUsers([e.requesterId]);
      await notify(tokens, {
        title: 'You are an approved buyer',
        body: `You are now an approved buyer for ${title}. This property has been withdrawn from the public feed exclusively for you for 6 hours. Please engage promptly—after 6 hours, ${title} will automatically return to the public feed so the seller does not lose would-be clients, though your connection and chat remain active for up to 7 days before closing automatically.`,
        data: { type: 'CONNECTION_UNLOCKED', listingId: e.listingId, connectionId: e.connectionId },
        imageUrl: cover,
      });
    }
    if (e.sellerId) {
      const tokens = await tokensForUsers([e.sellerId]);
      await notify(tokens, {
        title: 'Approved buyer connected',
        body: `An approved buyer has connected on ${title}, and the listing has been temporarily withdrawn from the public feed for 6 hours. You can mark them unresponsive at any time, or after 6 hours ${title} will automatically return to the public feed while the connection remains open for 7 days before closing automatically.`,
        data: { type: 'CONNECTION_UNLOCKED', listingId: e.listingId, connectionId: e.connectionId },
        imageUrl: cover,
      });
    }
  });

  on(EVENTS.CONNECTION_REJECTED, async (e) => {
    if (!e.requesterId) return;
    broadcastUsers([e.requesterId], 'connection:updated', { listingId: e.listingId, connectionId: e.connectionId });
    const tokens = await tokensForUsers([e.requesterId]);
    await notify(tokens, {
      title: 'Contact request update',
      body: e.note || 'Admin could not complete verification for this request.',
      data: { type: 'CONNECTION_REJECTED', listingId: e.listingId },
    });
  });

  // ── Chat ──
  on(EVENTS.CHAT_MESSAGE, async (e) => {
    if (!e.threadId) return;
    const payload = {
      threadId: e.threadId,
      listingId: e.listingId,
      connectionId: e.connectionId,
      senderId: e.senderId,
    };
    // Notify recipient room (and sender room for multi-device / list consistency)
    if (e.recipientId) broadcast(`user:${e.recipientId}`, 'chat:message', payload);
    if (e.senderId && e.senderId !== e.recipientId) {
      broadcast(`user:${e.senderId}`, 'chat:updated', payload);
    }
    if (!e.recipientId) return;
    const tokens = await tokensForUsers([e.recipientId]);
    const preview = e.body ? String(e.body).slice(0, 60) : 'New message';
    await notify(tokens, {
      title: e.senderName ? `${e.senderName}` : 'New message',
      body: preview,
      data: {
        type: 'CHAT_MESSAGE',
        threadId: e.threadId,
        listingId: e.listingId,
        connectionId: e.connectionId,
      },
    });
  });

  on(EVENTS.CHAT_THREAD_CLOSED, async (e) => {
    const ids = [e.buyerId, e.sellerId].filter(Boolean);
    if (!ids.length) return;
    broadcastUsers(ids, 'chat:updated', { threadId: e.threadId, listingId: e.listingId });
    const tokens = await tokensForUsers(ids);
    const cover = await listingCover(e.listingId);
    const expired = e.reason === 'CHAT_WINDOW_EXPIRED';
    await notify(tokens, {
      title: expired ? 'Connection closed automatically' : 'Chat closed',
      body: expired
        ? 'The 7-day connection window has ended. Chat access is closed and this connection is complete.'
        : 'This conversation has ended.',
      data: {
        type: 'CHAT_CLOSED',
        threadId: e.threadId,
        listingId: e.listingId,
        connectionId: e.connectionId,
        reason: e.reason || undefined,
      },
      imageUrl: cover,
    });
  });

  // ── Payments (wording: verification, not money) ──
  on(EVENTS.PAYMENT_VERIFIED, async (e) => {
    // Never fall back to the public channel: a missing userId must not fan out to everyone.
    broadcastUsers([e.userId], 'payment:verified', {
      reference: e.reference,
      kind: e.kind,
      listingId: e.listingId,
    });
    if (e.userId) {
      const tokens = await tokensForUsers([e.userId]);
      await notify(tokens, {
        title: 'Verification complete ✅',
        body:
          e.kind === 'CONNECTION'
            ? 'You can now chat with the seller inside the app.'
            : 'Your listing can proceed. Thank you.',
        data: { type: 'PAYMENT_VERIFIED', listingId: e.listingId, kind: e.kind },
      });
    }
  });

  on(EVENTS.PAYMENT_REJECTED, async (e) => {
    if (!e.userId) return;
    broadcastUsers([e.userId], 'payment:rejected', { listingId: e.listingId, reference: e.reference });
    const tokens = await tokensForUsers([e.userId]);
    await notify(tokens, {
      title: 'Verification needs attention',
      body: e.note || 'Please check the details and resubmit for admin review.',
      data: { type: 'PAYMENT_REJECTED', listingId: e.listingId },
    });
  });

  // ── Connection lock / 6h / failed ──
  on(EVENTS.CONNECTION_SIX_HOUR_REMINDER, async (e) => {
    const title = e.title ? String(e.title) : 'your listing';
    broadcast('public', 'listing:updated', { listingId: e.listingId });
    broadcastUsers([e.sellerId, e.requesterId], 'connection:updated', { listingId: e.listingId, connectionId: e.connectionId });
    const cover = await listingCover(e.listingId);
    if (e.sellerId) {
      const tokens = await tokensForUsers([e.sellerId]);
      await notify(tokens, {
        title: 'Listing back on the feed',
        body: `${title} has automatically returned to the public feed after 6 hours. Your approved buyer connection and chat stay open for up to 7 days. You can mark them unresponsive at any time.`,
        data: { type: 'CONNECTION_SIX_HOUR', listingId: e.listingId, connectionId: e.connectionId },
        imageUrl: cover,
      });
    }
    if (e.requesterId) {
      const tokens = await tokensForUsers([e.requesterId]);
      await notify(tokens, {
        title: 'Property returned to the feed',
        body: `${title} is visible to other buyers again after the 6-hour exclusive window. Your approved buyer connection and chat remain active until the 7-day window ends.`,
        data: { type: 'CONNECTION_SIX_HOUR', listingId: e.listingId, connectionId: e.connectionId },
        imageUrl: cover,
      });
    }
  });

  on(EVENTS.CONNECTION_FAILED, async (e) => {
    broadcastUsers([e.sellerId, e.requesterId], 'connection:updated', { listingId: e.listingId, connectionId: e.connectionId });
    broadcast('public', 'listing:updated', { listingId: e.listingId });
    if (e.requesterId) {
      const tokens = await tokensForUsers([e.requesterId]);
      await notify(tokens, {
        title: 'Connection ended',
        body: 'This connection was marked unsuccessful. Your chat stays open until its window ends. The listing is open to other buyers again.',
        data: { type: 'CONNECTION_FAILED', listingId: e.listingId, connectionId: e.connectionId },
      });
    }
    if (e.sellerId) {
      const tokens = await tokensForUsers([e.sellerId]);
      await notify(tokens, {
        title: 'Connection marked failed',
        body: 'That buyer connection is closed. Your listing is back on the public feed for new requests.',
        data: { type: 'CONNECTION_FAILED', listingId: e.listingId },
      });
    }
    // No admin re-approval required — listing stays / returns to the feed.
  });

  on(EVENTS.LISTING_STILL_AVAILABLE, async (e) => {
    broadcast('public', 'listing:updated', { listingId: e.listingId });
    broadcastUsers([e.sellerId], 'listing:updated', { listingId: e.listingId });
    broadcast('admin', 'listing:created', { listingId: e.listingId });
    const admins = await adminUserIds();
    const tokens = await tokensForUsers(admins);
    await notify(tokens, {
      title: 'Owner confirmed still available',
      body: e.title ? `"${String(e.title).slice(0, 36)}" — renew feed time?` : 'A seller confirmed their listing is still available.',
      data: { type: 'STILL_AVAILABLE', listingId: e.listingId },
    });
  });

  on(EVENTS.LISTING_LIFECYCLE_REMINDER, async (e) => {
    if (!e.sellerId) return;
    const tokens = await tokensForUsers([e.sellerId]);
    const day = e.day || 15;
    await notify(tokens, {
      title: day >= 25 ? 'Last days on the feed' : 'Is this still available?',
      body: e.title
        ? `"${String(e.title).slice(0, 32)}" — day ${day}. Confirm still available in the app so admin can renew.`
        : `Day ${day}: confirm your listing is still available so it can stay on the feed.`,
      data: { type: 'LIFECYCLE_REMINDER', listingId: e.listingId, day },
    });
  });

  on(EVENTS.LISTING_EXPIRED, async (e) => {
    broadcast('public', 'listing:updated', { listingId: e.listingId });
    broadcastUsers([e.sellerId], 'listing:status', { listingId: e.listingId, status: 'EXPIRED' });
    if (!e.sellerId) return;
    const tokens = await tokensForUsers([e.sellerId]);
    await notify(tokens, {
      title: 'Listing removed from feed',
      body: e.title
        ? `"${String(e.title).slice(0, 36)}" reached the end of its feed period.`
        : 'Your listing was removed from the public feed after 30 days.',
      data: { type: 'LISTING_EXPIRED', listingId: e.listingId },
    });
  });

  on(EVENTS.ADMIN_BROADCAST, async (e) => {
    const all = await allTokens();
    await notify(all, {
      title: e.title || 'EstatePal',
      body: e.body || '',
      data: { type: 'ADMIN_BROADCAST', ...(e.data || {}) },
    });
  });

  // Wildcard debug in development
  if (process.env.NODE_ENV !== 'production') {
    on('*', (e) => console.log(`[event] ${e.event}`, e.listingId || e.reference || e.threadId || ''));
  }

  console.log('[events] listeners registered (v6 marketplace)');
}

module.exports = { registerListeners };
