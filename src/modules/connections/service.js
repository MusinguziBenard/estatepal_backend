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
    // FAILED is terminal for this buyer on this listing — no reconnect
    if (existing.status === 'FAILED') {
      throw conflict('This connection was closed. You cannot request this listing again.');
    }
  }

  const fee = config.fees?.connection || 5000;
  // REJECTED / EXPIRED can try again; FAILED cannot
  const isRestart = existing && ['REJECTED', 'EXPIRED'].includes(existing.status);

  let data = null;
  let lastError = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const ref = attempt === 0 ? reference('CON') : referenceRetry('CON');
    if (isRestart) {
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
        if (msg.includes('reference')) continue;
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

  if (!isRestart) {
    await supabase
      .from('listings')
      .update({ requests_count: (listing.requests_count || 0) + 1 })
      .eq('id', listingId);
  }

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
    .select('*, listings!connections_listing_id_fkey(title)')
    .eq('requester_id', userId)
    .order('created_at', { ascending: false });
  if (error) throw error;
  return (data || []).map((r) => mapConnection(r, 'SENT', r.listings?.title));
}

/**
 * Seller inbox: all connections for their listings (or one listing).
 * Loads requester profiles separately so a bad PostgREST embed never hides rows.
 */
async function received(sellerId, listingId) {
  let listingIds;
  if (listingId) {
    const id = Array.isArray(listingId) ? listingId[0] : String(listingId);
    const { data: l } = await supabase.from('listings').select('id, seller_id').eq('id', id).maybeSingle();
    if (!l || l.seller_id !== sellerId) return [];
    listingIds = [l.id];
  } else {
    const { data: mineListings } = await supabase.from('listings').select('id').eq('seller_id', sellerId);
    listingIds = (mineListings || []).map((x) => x.id);
  }
  if (!listingIds.length) return [];

  const { data, error } = await supabase
    .from('connections')
    .select('*, listings!connections_listing_id_fkey(title)')
    .in('listing_id', listingIds)
    .order('created_at', { ascending: false });

  if (error) {
    console.error('[connections] received query error', error);
    throw error;
  }

  const rows = data || [];
  if (!rows.length) return [];

  const requesterIds = [...new Set(rows.map((r) => r.requester_id).filter(Boolean))];
  const profileById = {};
  if (requesterIds.length) {
    const { data: users, error: userErr } = await supabase
      .from('users')
      .select('id, name, phone')
      .in('id', requesterIds);
    if (userErr) {
      console.warn('[connections] received user lookup failed', userErr.message);
    } else {
      for (const u of users || []) profileById[u.id] = u;
    }
  }

  return rows.map((r) => {
    const profile = profileById[r.requester_id] || {};
    return mapConnection(
      {
        ...r,
        requester_name: profile.name || 'Buyer',
        requester_phone: profile.phone || '',
      },
      'RECEIVED',
      r.listings?.title
    );
  });
}

async function countsByListingIds(listingIds) {
  if (!listingIds || !listingIds.length) return {};
  const { data, error } = await supabase
    .from('connections')
    .select('listing_id')
    .in('listing_id', listingIds);
  if (error) {
    console.warn('[connections] countsByListingIds', error.message);
    return {};
  }
  const counts = {};
  for (const row of data || []) {
    counts[row.listing_id] = (counts[row.listing_id] || 0) + 1;
  }
  return counts;
}

async function markFailed(connectionId, userId, { reason, isAdmin = false } = {}) {
  const { data: conn } = await supabase.from('connections').select('*').eq('id', connectionId).maybeSingle();
  if (!conn) throw notFound('Connection not found');
  if (conn.status !== 'UNLOCKED') throw conflict('Only an active unlocked connection can be marked failed');

  const { data: listing } = await supabase.from('listings').select('*').eq('id', conn.listing_id).maybeSingle();
  if (!listing) throw notFound('Listing not found');

  if (!isAdmin) {
    if (listing.seller_id !== userId) throw forbidden('Only the property owner can mark this connection failed');
    // Owner may mark unresponsive at any time after unlock (instant feed return)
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

  emit(EVENTS.CONNECTION_FAILED, {
    connectionId,
    listingId: listing.id,
    sellerId: listing.seller_id,
    requesterId: conn.requester_id,
    reason: reason || 'UNRESPONSIVE',
  });

  return { ok: true, listingId: listing.id, status: 'FAILED', listingStatus: listingPatch.status || listing.status };
}


/**
 * Permanently delete a connection row.
 * Regular users may only delete closed connections (FAILED, REJECTED, EXPIRED) they own
 * (as requester or as listing seller). Admins may delete any.
 * Active UNLOCKED / pending connections require admin.
 */
async function remove(connectionId, userId, { isAdmin = false } = {}) {
  const { data: conn } = await supabase.from('connections').select('*').eq('id', connectionId).maybeSingle();
  if (!conn) throw notFound('Connection not found');

  const closed = ['FAILED', 'REJECTED', 'EXPIRED'].includes(conn.status);
  if (!isAdmin) {
    if (!closed) {
      throw forbidden('Only closed connections can be deleted. Mark as failed first, or ask admin.');
    }
    const { data: listing } = await supabase
      .from('listings')
      .select('seller_id')
      .eq('id', conn.listing_id)
      .maybeSingle();
    const isSeller = listing && listing.seller_id === userId;
    const isRequester = conn.requester_id === userId;
    if (!isSeller && !isRequester) throw forbidden('Not allowed to delete this connection');
  }

  // Clear listing deal pointers if still pointing here
  await supabase
    .from('listings')
    .update({
      feed_locked_at: null,
      feed_locked_by_connection_id: null,
      active_connection_id: null,
    })
    .eq('active_connection_id', connectionId);

  await supabase
    .from('listings')
    .update({
      feed_locked_by_connection_id: null,
    })
    .eq('feed_locked_by_connection_id', connectionId);

  // Close open chat threads for this connection
  await supabase
    .from('chat_threads')
    .update({ closed_at: new Date().toISOString(), closed_reason: 'CONNECTION_DELETED' })
    .eq('connection_id', connectionId)
    .is('closed_at', null);

  const listingId = conn.listing_id;
  const { error } = await supabase.from('connections').delete().eq('id', connectionId);
  if (error) throw error;

  // Keep listings.requests_count in sync so Inbox badges match the real list
  if (listingId) {
    const { count } = await supabase
      .from('connections')
      .select('id', { count: 'exact', head: true })
      .eq('listing_id', listingId);
    await supabase
      .from('listings')
      .update({ requests_count: count || 0 })
      .eq('id', listingId);
  }

  return { ok: true, id: connectionId, listingId };
}

module.exports = { request, mine, received, markFailed, countsByListingIds, remove };
