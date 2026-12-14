const { supabase } = require('../../db/supabase');
const config = require('../../config');
const { reference, referenceRetry } = require('../../utils/crypto');
const { mapConnection } = require('../../utils/mappers');
const { notFound, forbidden, validation, conflict } = require('../../utils/errors');
const { emit, EVENTS } = require('../../events/bus');

async function request(listingId, userId) {
  const { data: listing } = await supabase.from('listings').select('*').eq('id', listingId).maybeSingle();
  if (!listing || listing.status !== 'PUBLISHED') throw notFound('Listing not found');
  if (listing.unavailable_at || listing.feed_locked_at) {
    throw conflict('This property is currently unavailable for new connections.');
  }
  if (listing.seller_id === userId) throw validation('Cannot connect to your own listing');

  // Existing connection from this user?
  const { data: existing } = await supabase
    .from('connections')
    .select('*')
    .eq('listing_id', listingId)
    .eq('requester_id', userId)
    .maybeSingle();

  if (existing) {
    if (['UNLOCKED', 'AWAITING_PAYMENT', 'PROOF_SUBMITTED'].includes(existing.status)) {
      return mapConnection(existing, 'SENT', listing.title);
    }
    // FAILED / REJECTED / EXPIRED → allow new request by updating row
  }

  const fee = config.fees?.connection || 5000;

  let data = null;
  let lastError = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const ref = attempt === 0 ? reference('CON') : referenceRetry('CON');
    if (existing && ['FAILED', 'REJECTED', 'EXPIRED'].includes(existing.status)) {
      const result = await supabase
        .from('connections')
        .update({
          status: 'AWAITING_PAYMENT',
          fee_ugx: fee,
          reference: ref,
          unlocked_at: null,
          chat_expires_at: null,
          feed_lock_reminded_at: null,
          failed_at: null,
          failed_by: null,
          fail_reason: null,
        })
        .eq('id', existing.id)
        .select('*')
        .single();
      if (!result.error) {
        data = result.data;
        break;
      }
      lastError = result.error;
    } else {
      const result = await supabase
        .from('connections')
        .insert({
          listing_id: listingId,
          requester_id: userId,
          status: 'AWAITING_PAYMENT',
          fee_ugx: fee,
          reference: ref,
        })
        .select('*')
        .single();
      if (!result.error) {
        data = result.data;
        break;
      }
      lastError = result.error;
      const msg = String(result.error.message || '');
      if (result.error.code === '23505' || msg.includes('duplicate key')) {
        // unique (listing_id, requester_id) or reference
        if (msg.includes('reference')) continue;
        // already exists — fetch
        const { data: again } = await supabase
          .from('connections')
          .select('*')
          .eq('listing_id', listingId)
          .eq('requester_id', userId)
          .maybeSingle();
        if (again) return mapConnection(again, 'SENT', listing.title);
      }
      throw result.error;
    }
  }
  if (!data) {
    console.error('[connections] request failed', lastError);
    throw validation('Could not start connection. Please try again.');
  }

  // bump requests_count
  await supabase
    .from('listings')
    .update({ requests_count: (listing.requests_count || 0) + 1 })
    .eq('id', listingId);

  emit(EVENTS.CONNECTION_REQUESTED, {
    connectionId: data.id,
    listingId,
    listingTitle: listing.title,
    sellerId: listing.seller_id,
    requesterId: userId,
  });

  return mapConnection(data, 'SENT', listing.title);
}

async function mine(userId) {
  const { data, error } = await supabase
    .from('connections')
    .select('*, listings(title)')
    .eq('requester_id', userId)
    .order('created_at', { ascending: false });
  if (error) throw error;
  return (data || []).map((r) => mapConnection(r, 'SENT', r.listings?.title));
}

async function received(sellerId, listingId) {
  let listingIds;
  if (listingId) {
    const { data: l } = await supabase.from('listings').select('id, seller_id').eq('id', listingId).maybeSingle();
    if (!l || l.seller_id !== sellerId) return [];
    listingIds = [listingId];
  } else {
    const { data: mineListings } = await supabase.from('listings').select('id').eq('seller_id', sellerId);
    listingIds = (mineListings || []).map((x) => x.id);
  }
  if (!listingIds.length) return [];

  const { data, error } = await supabase
    .from('connections')
    .select('*, listings(title), users:requester_id(name, phone)')
    .in('listing_id', listingIds)
    .order('created_at', { ascending: false });
  if (error) throw error;

  return (data || []).map((r) =>
    mapConnection(
      {
        ...r,
        requester_name: r.users?.name || 'Buyer',
        requester_phone: r.users?.phone || '',
      },
      'RECEIVED',
      r.listings?.title
    )
  );
}

/**
 * Owner (after 6h) or admin marks connection failed.
 * Closes this connection only. Listing returns to the public feed (PUBLISHED)
 * when this connection was the active deal lock — it is NOT sent to PENDING_REAPPROVAL.
 * Previous buyer's chat window remains until chat_expires_at.
 */
async function markFailed(connectionId, userId, { reason, isAdmin = false } = {}) {
  const { data: conn } = await supabase.from('connections').select('*').eq('id', connectionId).maybeSingle();
  if (!conn) throw notFound('Connection not found');
  if (conn.status !== 'UNLOCKED') throw conflict('Only an active unlocked connection can be marked failed');

  const { data: listing } = await supabase.from('listings').select('*').eq('id', conn.listing_id).maybeSingle();
  if (!listing) throw notFound('Listing not found');

  if (!isAdmin) {
    if (listing.seller_id !== userId) throw forbidden('Only the property owner can mark this connection failed');
    // Owner must wait 6 hours from unlock
    if (conn.unlocked_at) {
      const unlockMs = new Date(conn.unlocked_at).getTime();
      if (Date.now() - unlockMs < 6 * 60 * 60 * 1000) {
        throw forbidden('You can mark the connection as failed after 6 hours from unlock.');
      }
    }
  }

  const now = new Date().toISOString();
  await supabase
    .from('connections')
    .update({
      status: 'FAILED',
      failed_at: now,
      failed_by: userId,
      fail_reason: reason || 'UNRESPONSIVE',
    })
    .eq('id', connectionId);

  // Withdraw this connection from the listing and put the listing back on the feed.
  // Do NOT send the listing to PENDING_REAPPROVAL — only end the failed deal.
  const wasActiveDeal =
    listing.active_connection_id === connectionId ||
    listing.feed_locked_by_connection_id === connectionId ||
    listing.status === 'IN_DEAL';

  const listingPatch = {
    feed_locked_at: null,
    feed_locked_by_connection_id: null,
    active_connection_id: null,
  };
  if (wasActiveDeal && !listing.unavailable_at) {
    listingPatch.status = 'PUBLISHED';
  }

  await supabase.from('listings').update(listingPatch).eq('id', listing.id);

  // Chat stays open until chat_expires_at (do not close thread here)

  emit(EVENTS.CONNECTION_FAILED, {
    connectionId,
    listingId: listing.id,
    sellerId: listing.seller_id,
    requesterId: conn.requester_id,
    reason: reason || 'UNRESPONSIVE',
  });

  return { ok: true, listingId: listing.id, status: 'FAILED', listingStatus: listingPatch.status || listing.status };
}

module.exports = { request, mine, received, markFailed };
