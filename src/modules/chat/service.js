const { supabase } = require('../../db/supabase');
const { notFound, forbidden, validation, conflict } = require('../../utils/errors');
const { emit, EVENTS } = require('../../events/bus');
const { publish } = require('../../services/realtime');

/**
 * Ensure a chat thread exists for an UNLOCKED connection.
 * Creates it lazily on first message or when opening the chat screen.
 */
async function ensureThread(connectionId, userId) {
  // No nested embeds — live DB may lack FKs in PostgREST schema cache.
  const { data: conn } = await supabase
    .from('connections')
    .select('*')
    .eq('id', connectionId)
    .maybeSingle();
  if (!conn) throw notFound('Connection not found');
  if (conn.status !== 'UNLOCKED') {
    throw forbidden('Chat is only available after contact is unlocked');
  }

  const { data: listing } = await supabase
    .from('listings')
    .select('id, seller_id, status, unavailable_at, title')
    .eq('id', conn.listing_id)
    .maybeSingle();
  if (!listing) throw notFound('Listing not found');
  if (listing.unavailable_at || ['SOLD', 'LEASED', 'UNAVAILABLE', 'EXPIRED', 'REJECTED'].includes(listing.status)) {
    throw conflict('This property is no longer available. Chat is closed.');
  }

  const isBuyer = conn.requester_id === userId;
  const isSeller = listing.seller_id === userId;
  if (!isBuyer && !isSeller) throw forbidden('Not a participant of this connection');

  // Existing open thread?
  let { data: thread } = await supabase
    .from('chat_threads')
    .select('*')
    .eq('connection_id', connectionId)
    .maybeSingle();

  if (thread) {
    if (thread.closed_at) {
      throw conflict('This chat was closed because the property is no longer available.');
    }
    const profiles = await loadProfiles([thread.buyer_id, thread.seller_id]);
    return mapThread(thread, listing.title, userId, profiles);
  }

  // Create
  const { data: created, error } = await supabase
    .from('chat_threads')
    .insert({
      listing_id: listing.id,
      connection_id: connectionId,
      buyer_id: conn.requester_id,
      seller_id: listing.seller_id,
    })
    .select('*')
    .single();
  if (error) throw error;

  const profiles = await loadProfiles([created.buyer_id, created.seller_id]);
  return mapThread(created, listing.title, userId, profiles);
}

/** Public chat profile (name + photo) for the people in a conversation. */
async function loadProfiles(ids) {
  const unique = [...new Set((ids || []).filter(Boolean))];
  const map = {};
  if (!unique.length) return map;
  const { data, error } = await supabase
    .from('users')
    .select('id, name, profile_picture_url')
    .in('id', unique);
  if (error) {
    console.warn('[chat] profile lookup failed', error.message);
    return map;
  }
  for (const u of data || []) {
    map[u.id] = { id: u.id, name: u.name || undefined, avatarUrl: u.profile_picture_url || undefined };
  }
  return map;
}

function mapThread(row, listingTitle, viewerId, profiles, extras = {}) {
  const buyer = profiles?.[row.buyer_id] || { id: row.buyer_id };
  const seller = profiles?.[row.seller_id] || { id: row.seller_id };
  return {
    buyer,
    seller,
    other: viewerId ? (row.buyer_id === viewerId ? seller : buyer) : undefined,
    id: row.id,
    listingId: row.listing_id,
    connectionId: row.connection_id,
    buyerId: row.buyer_id,
    sellerId: row.seller_id,
    closedAt: row.closed_at,
    closedReason: row.closed_reason,
    lastMessageAt: row.last_message_at,
    listingTitle: listingTitle || null,
    createdAt: row.created_at,
    unreadCount: extras.unreadCount ?? 0,
    lastMessagePreview: extras.lastMessagePreview ?? null,
    lastMessageSenderId: extras.lastMessageSenderId ?? null,
  };
}

function mapMessage(row) {
  return {
    id: row.id,
    threadId: row.thread_id,
    senderId: row.sender_id,
    body: row.body,
    readAt: row.read_at,
    deliveredAt: row.delivered_at || null,
    isAutomated: !!row.is_automated,
    createdAt: row.created_at,
  };
}

async function listThreads(userId) {
  const { data, error } = await supabase
    .from('chat_threads')
    .select('*')
    .or(`buyer_id.eq.${userId},seller_id.eq.${userId}`)
    .order('last_message_at', { ascending: false, nullsFirst: false });
  if (error) throw error;
  const rows = data || [];
  const listingIds = [...new Set(rows.map((t) => t.listing_id).filter(Boolean))];
  const titles = {};
  if (listingIds.length) {
    const { data: listings } = await supabase.from('listings').select('id, title').in('id', listingIds);
    for (const l of listings || []) titles[l.id] = l.title;
  }
  const profiles = await loadProfiles(rows.flatMap((t) => [t.buyer_id, t.seller_id]));

  const threadIds = rows.map((t) => t.id);
  const unreadByThread = {};
  const lastByThread = {};
  if (threadIds.length) {
    const { data: msgs } = await supabase
      .from('chat_messages')
      .select('id, thread_id, sender_id, body, read_at, created_at, is_automated')
      .in('thread_id', threadIds)
      .order('created_at', { ascending: false });
    for (const m of msgs || []) {
      if (!lastByThread[m.thread_id]) lastByThread[m.thread_id] = m;
      if (m.sender_id !== userId && !m.read_at) {
        unreadByThread[m.thread_id] = (unreadByThread[m.thread_id] || 0) + 1;
      }
    }

    // Opening the chat list means incoming messages reached this device: mark them delivered
    // (double grey tick for the sender) and tell each sender once per thread.
    try {
      const { data: delivered } = await supabase
        .from('chat_messages')
        .update({ delivered_at: new Date().toISOString() })
        .in('thread_id', threadIds)
        .neq('sender_id', userId)
        .is('delivered_at', null)
        .select('id, thread_id, sender_id');
      const notified = new Set();
      for (const d of delivered || []) {
        const k = `${d.thread_id}:${d.sender_id}`;
        if (notified.has(k)) continue;
        notified.add(k);
        publish(`user:${d.sender_id}`, 'chat:updated', { threadId: d.thread_id });
      }
    } catch (err) {
      console.warn('[chat] delivered update failed', err?.message || err);
    }
  }

  const mapped = rows.map((t) => {
    const last = lastByThread[t.id];
    return mapThread(t, titles[t.listing_id], userId, profiles, {
      unreadCount: unreadByThread[t.id] || 0,
      lastMessagePreview: last ? String(last.body || '').slice(0, 120) : null,
      lastMessageSenderId: last ? last.sender_id : null,
    });
  });

  mapped.sort((a, b) => {
    const au = a.unreadCount > 0 ? 1 : 0;
    const bu = b.unreadCount > 0 ? 1 : 0;
    if (au !== bu) return bu - au;
    const at = a.lastMessageAt ? new Date(a.lastMessageAt).getTime() : 0;
    const bt = b.lastMessageAt ? new Date(b.lastMessageAt).getTime() : 0;
    return bt - at;
  });
  return mapped;
}

async function getMessages(threadId, userId, { cursor, limit = 50 } = {}) {
  const { data: thread } = await supabase.from('chat_threads').select('*').eq('id', threadId).maybeSingle();
  if (!thread) throw notFound('Thread not found');
  if (thread.buyer_id !== userId && thread.seller_id !== userId) {
    throw forbidden('Not a participant');
  }

  let query = supabase
    .from('chat_messages')
    .select('*')
    .eq('thread_id', threadId)
    .order('created_at', { ascending: false })
    .limit(Math.min(Number(limit) || 50, 100));

  if (cursor) {
    query = query.lt('created_at', cursor);
  }

  const { data, error } = await query;
  if (error) throw error;

  // Mark incoming as read (also delivered), and tell the sender so their ticks turn blue live.
  const nowIso = new Date().toISOString();
  const { data: newlyRead } = await supabase
    .from('chat_messages')
    .update({ read_at: nowIso, delivered_at: nowIso })
    .eq('thread_id', threadId)
    .neq('sender_id', userId)
    .is('read_at', null)
    .select('id');
  if (newlyRead && newlyRead.length) {
    const otherId = thread.buyer_id === userId ? thread.seller_id : thread.buyer_id;
    publish(`user:${otherId}`, 'chat:updated', { threadId, listingId: thread.listing_id });
    // The reader's own unread badge changed too (other devices / chat list).
    publish(`user:${userId}`, 'chat:updated', { threadId, listingId: thread.listing_id });
  }

  const messages = (data || []).map(mapMessage).reverse();
  const profiles = await loadProfiles([thread.buyer_id, thread.seller_id]);
  return {
    thread: mapThread(thread, undefined, userId, profiles),
    // `items` is what the mobile app reads; `messages` kept for older clients.
    items: messages,
    messages,
    nextCursor: data && data.length ? data[data.length - 1].created_at : null,
  };
}

async function sendMessage(threadId, userId, body) {
  const text = String(body || '').trim();
  if (!text || text.length > 2000) throw validation('Message must be 1–2000 characters');

  const { data: thread } = await supabase
    .from('chat_threads')
    .select('*')
    .eq('id', threadId)
    .maybeSingle();
  if (!thread) throw notFound('Thread not found');
  if (thread.buyer_id !== userId && thread.seller_id !== userId) {
    throw forbidden('Not a participant');
  }
  if (thread.closed_at) {
    throw conflict('This chat is closed. The property is no longer available.');
  }
  if (thread.expires_at && new Date(thread.expires_at).getTime() < Date.now()) {
    await supabase
      .from('chat_threads')
      .update({ closed_at: new Date().toISOString(), closed_reason: 'CHAT_WINDOW_EXPIRED' })
      .eq('id', threadId);
    throw conflict('This chat window has expired (7 days).');
  }
  const { data: listing } = await supabase
    .from('listings')
    .select('id, status, unavailable_at, title')
    .eq('id', thread.listing_id)
    .maybeSingle();
  if (listing?.unavailable_at || ['SOLD', 'LEASED', 'UNAVAILABLE'].includes(listing?.status)) {
    // Defensive close
    await supabase
      .from('chat_threads')
      .update({ closed_at: new Date().toISOString(), closed_reason: 'LISTING_UNAVAILABLE' })
      .eq('id', threadId);
    throw conflict('This property is no longer available. Chat is closed.');
  }

  const { data: msg, error } = await supabase
    .from('chat_messages')
    .insert({
      thread_id: threadId,
      sender_id: userId,
      body: text,
    })
    .select('*')
    .single();
  if (error) throw error;

  await supabase
    .from('chat_threads')
    .update({ last_message_at: msg.created_at })
    .eq('id', threadId);

  const recipientId = thread.buyer_id === userId ? thread.seller_id : thread.buyer_id;

  // Resolve sender name for push
  const { data: sender } = await supabase.from('users').select('name').eq('id', userId).maybeSingle();

  emit(EVENTS.CHAT_MESSAGE, {
    threadId,
    listingId: thread.listing_id,
    connectionId: thread.connection_id,
    senderId: userId,
    senderName: sender?.name || 'User',
    recipientId,
    body: text,
  });

  return mapMessage(msg);
}

/**
 * Open chat by connection id (convenience for frontend after unlock).
 */
async function openByConnection(connectionId, userId) {
  return ensureThread(connectionId, userId);
}


/**
 * Ensure thread for unlocked connection + automated opener visible to both parties.
 * Idempotent: unique connection_id + only inserts opener when thread has zero messages.
 * Notifies BOTH buyer and seller (push + realtime).
 */
async function ensureThreadWithOpener({
  connectionId,
  listingId,
  buyerId,
  sellerId,
  listingTitle,
  buyerName,
  sellerName,
  expiresAt,
}) {
  if (!connectionId || !listingId || !buyerId || !sellerId) return null;

  let { data: thread } = await supabase
    .from('chat_threads')
    .select('*')
    .eq('connection_id', connectionId)
    .maybeSingle();

  if (!thread) {
    const { data: created, error } = await supabase
      .from('chat_threads')
      .insert({
        listing_id: listingId,
        connection_id: connectionId,
        buyer_id: buyerId,
        seller_id: sellerId,
        expires_at: expiresAt || null,
      })
      .select('*')
      .single();
    if (error) {
      const again = await supabase
        .from('chat_threads')
        .select('*')
        .eq('connection_id', connectionId)
        .maybeSingle();
      thread = again.data;
      if (!thread) throw error;
    } else {
      thread = created;
    }
  } else if (expiresAt) {
    await supabase
      .from('chat_threads')
      .update({ expires_at: expiresAt, closed_at: null, closed_reason: null })
      .eq('id', thread.id);
  }

  const { count } = await supabase
    .from('chat_messages')
    .select('id', { count: 'exact', head: true })
    .eq('thread_id', thread.id);

  if ((count || 0) > 0) return thread;

  const title = listingTitle || 'this listing';
  const bName = buyerName || 'Buyer';
  const sName = sellerName || 'Seller';
  // One message in the shared thread (both see it). From seller so it sits naturally in the convo.
  const body =
    `Connection approved for "${title}". ` +
    `${bName} and ${sName}, you can chat here about availability, viewing, or making an offer. ` +
    `Quick replies: "Is it still available?" · "I'd like to make an offer" · "When can we talk?"`;

  const { data: msg, error: msgErr } = await supabase
    .from('chat_messages')
    .insert({
      thread_id: thread.id,
      sender_id: sellerId,
      body,
      is_automated: true,
    })
    .select('*')
    .single();
  if (msgErr) {
    console.warn('[chat] opener insert failed', msgErr.message);
    return thread;
  }

  await supabase
    .from('chat_threads')
    .update({ last_message_at: msg.created_at })
    .eq('id', thread.id);

  // Notify BOTH parties so each sees the deal chat immediately
  const notifyPayload = {
    threadId: thread.id,
    listingId,
    connectionId,
    senderId: sellerId,
    senderName: 'Deals',
    body,
  };
  emit(EVENTS.CHAT_MESSAGE, { ...notifyPayload, recipientId: buyerId });
  emit(EVENTS.CHAT_MESSAGE, { ...notifyPayload, recipientId: sellerId });

  return thread;
}

/** Ephemeral typing signal — never stored. */
async function signalTyping(threadId, userId, isTyping) {
  const { data: thread } = await supabase.from('chat_threads').select('*').eq('id', threadId).maybeSingle();
  if (!thread) throw notFound('Thread not found');
  if (thread.buyer_id !== userId && thread.seller_id !== userId) throw forbidden('Not a participant');
  if (thread.closed_at) return { ok: true };
  const recipientId = thread.buyer_id === userId ? thread.seller_id : thread.buyer_id;
  emit(EVENTS.CHAT_TYPING, {
    threadId,
    userId,
    recipientId,
    isTyping: !!isTyping,
  });
  return { ok: true };
}

module.exports = {
  ensureThread,
  ensureThreadWithOpener,
  listThreads,
  getMessages,
  sendMessage,
  openByConnection,
  signalTyping,
};
