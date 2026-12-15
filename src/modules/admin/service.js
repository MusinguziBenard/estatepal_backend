const { supabase } = require('../../db/supabase');
const config = require('../../config');
const { notFound, conflict, validation } = require('../../utils/errors');
const { emit, EVENTS } = require('../../events/bus');
const { mapListing, mapUser } = require('../../utils/mappers');
const { verifyProof } = require('../payments/service');
const { uploadImage, destroyByUrl } = require('../../services/cloudinary');

async function logAction(adminId, action, entityType, entityId, meta = {}) {
  await supabase.from('admin_actions').insert({
    admin_id: adminId,
    action,
    entity_type: entityType,
    entity_id: entityId,
    meta,
  });
  emit(EVENTS.ADMIN_ACTION, { adminId, action, entityType, entityId, meta });
}

async function dashboard() {
  const [users, listings, pendingProofs, published, connections] = await Promise.all([
    supabase.from('users').select('*', { count: 'exact', head: true }),
    supabase.from('listings').select('*', { count: 'exact', head: true }),
    supabase.from('payment_proofs').select('*', { count: 'exact', head: true }).eq('status', 'PENDING'),
    supabase.from('listings').select('*', { count: 'exact', head: true }).eq('status', 'PUBLISHED'),
    supabase.from('connections').select('*', { count: 'exact', head: true }),
  ]);

  return {
    users: users.count || 0,
    listings: listings.count || 0,
    published: published.count || 0,
    pendingProofs: pendingProofs.count || 0,
    connections: connections.count || 0,
  };
}

async function listPendingProofs() {
  // Plain selects — live DB may not expose FKs in PostgREST schema cache.
  const { data, error } = await supabase
    .from('payment_proofs')
    .select('*')
    .eq('status', 'PENDING')
    .order('created_at', { ascending: true });
  if (error) throw error;
  const rows = data || [];
  if (!rows.length) return [];

  const userIds = [...new Set(rows.map((r) => r.user_id).filter(Boolean))];
  const listingIds = [...new Set(rows.map((r) => r.listing_id).filter(Boolean))];
  const usersById = {};
  const listingsById = {};
  if (userIds.length) {
    const { data: users } = await supabase.from('users').select('id, phone, name').in('id', userIds);
    for (const u of users || []) usersById[u.id] = u;
  }
  if (listingIds.length) {
    const { data: listings } = await supabase.from('listings').select('id, title, reference').in('id', listingIds);
    for (const l of listings || []) listingsById[l.id] = l;
  }

  return rows.map((r) => ({
    ...r,
    users: usersById[r.user_id] ? { phone: usersById[r.user_id].phone, name: usersById[r.user_id].name } : null,
    listings: listingsById[r.listing_id]
      ? { title: listingsById[r.listing_id].title, reference: listingsById[r.listing_id].reference }
      : null,
  }));
}

async function listListings({ status, q, limit = 50 }) {
  let query = supabase.from('listings').select('*').order('created_at', { ascending: false }).limit(limit);
  if (status) query = query.eq('status', status);
  if (q) query = query.or(`title.ilike.%${q}%,district.ilike.%${q}%,reference.ilike.%${q}%`);
  const { data, error } = await query;
  if (error) throw error;
  const rows = data || [];
  const sellerIds = [...new Set(rows.map((r) => r.seller_id).filter(Boolean))];
  const sellersById = {};
  if (sellerIds.length) {
    const { data: sellers } = await supabase.from('users').select('id, phone, name').in('id', sellerIds);
    for (const s of sellers || []) sellersById[s.id] = s;
  }
  return rows.map((r) => {
    const mapped = mapListing(r, { isUnlocked: true, isOwner: true, hideOwnership: false });
    const s = sellersById[r.seller_id];
    if (s) {
      mapped.sellerName = s.name;
      mapped.sellerPhone = s.phone;
    }
    return mapped;
  });
}

async function approveListing(listingId, adminId, { note } = {}) {
  const { data: listing } = await supabase.from('listings').select('*').eq('id', listingId).maybeSingle();
  if (!listing) throw notFound('Listing not found');

  // Prefer verifying via proof if one exists
  const { data: proof } = await supabase
    .from('payment_proofs')
    .select('*')
    .eq('listing_id', listingId)
    .eq('kind', 'LISTING')
    .eq('status', 'PENDING')
    .maybeSingle();

  if (proof) {
    return verifyProof(proof.id, adminId, { approve: true, note });
  }

  // Direct approve (e.g. under review)
  if (!['PROOF_SUBMITTED', 'UNDER_REVIEW', 'AWAITING_PAYMENT', 'PENDING_REAPPROVAL', 'EXPIRED', 'IN_DEAL'].includes(listing.status)) {
    throw conflict(`Cannot approve from status ${listing.status}`);
  }

  const expires = new Date();
  expires.setDate(expires.getDate() + (config.listingExpiryDays || 30));
  const nowIso = new Date().toISOString();

  // Full publish path: clear feed lock, reset lifecycle timers (esp. PENDING_REAPPROVAL / re-list)
  const { data: updated } = await supabase
    .from('listings')
    .update({
      status: 'PUBLISHED',
      published_at: listing.published_at || nowIso,
      renewed_at: nowIso,
      expires_at: expires.toISOString(),
      still_available_requested_at: null,
      lifecycle_reminder_15_sent_at: null,
      lifecycle_reminder_20_sent_at: null,
      lifecycle_reminder_25_sent_at: null,
      feed_locked_at: null,
      feed_locked_by_connection_id: null,
      active_connection_id: null,
      unavailable_at: null,
      unavailable_reason: null,
      rejection_reason: null,
    })
    .eq('id', listingId)
    .select('*')
    .single();

  const mapped = mapListing(updated, { isUnlocked: true, isOwner: true, hideOwnership: false });
  emit(EVENTS.LISTING_APPROVED, {
    listing: mapped,
    sellerId: updated.seller_id,
    listingId: updated.id,
  });
  await logAction(adminId, 'LISTING_APPROVE', 'listing', listingId, { note, previousStatus: listing.status });
  return { ok: true, listing: mapped };
}

async function rejectListing(listingId, adminId, { reason } = {}) {
  const { data: listing } = await supabase.from('listings').select('*').eq('id', listingId).maybeSingle();
  if (!listing) throw notFound('Listing not found');

  await supabase
    .from('listings')
    .update({ status: 'REJECTED', rejection_reason: reason || null })
    .eq('id', listingId);

  // Reject pending proof if any
  await supabase
    .from('payment_proofs')
    .update({
      status: 'REJECTED',
      reviewed_by: adminId,
      reviewed_at: new Date().toISOString(),
      note: reason || null,
    })
    .eq('listing_id', listingId)
    .eq('status', 'PENDING');

  emit(EVENTS.LISTING_REJECTED, {
    listingId,
    sellerId: listing.seller_id,
    reason,
  });
  await logAction(adminId, 'LISTING_REJECT', 'listing', listingId, { reason });
  return { ok: true };
}

async function reviewProof(proofId, adminId, body) {
  const result = await verifyProof(proofId, adminId, body);
  await logAction(adminId, body.approve === false ? 'PROOF_REJECT' : 'PROOF_VERIFY', 'payment_proof', proofId, body);
  return result;
}

async function listUsers({ limit = 50, q } = {}) {
  let query = supabase.from('users').select('*').order('created_at', { ascending: false }).limit(limit);
  if (q) query = query.ilike('phone', `%${q}%`);
  const { data, error } = await query;
  if (error) throw error;
  return (data || []).map((u) => mapUser(u, { admin: true }));
}

async function setUserRole(userId, role, adminId) {
  if (!['user', 'admin'].includes(role)) throw conflict('Invalid role');
  const { data, error } = await supabase.from('users').update({ role }).eq('id', userId).select('*').single();
  if (error) throw error;
  await logAction(adminId, 'USER_ROLE', 'user', userId, { role });
  return mapUser(data);
}

async function listVerifications() {
  const { data, error } = await supabase
    .from('users')
    .select('*')
    .eq('identity_verification_status', 'PENDING')
    .order('id_submitted_at', { ascending: true });
  if (error) throw error;
  return (data || []).map((u) => mapUser(u, { admin: true }));
}

async function setIdentityStatus(userId, status, adminId, { reason } = {}) {
  const allowed = ['NONE', 'PENDING', 'VERIFIED', 'REJECTED'];
  if (!allowed.includes(status)) throw conflict('Invalid status');
  const { data, error } = await supabase
    .from('users')
    .update({ identity_verification_status: status, identity_rejection_reason: status === 'REJECTED' ? reason || null : null })
    .eq('id', userId)
    .select('*')
    .single();
  if (error) throw error;
  await logAction(adminId, 'IDENTITY_STATUS', 'user', userId, { status, reason });

  if (status === 'VERIFIED') emit(EVENTS.IDENTITY_VERIFIED, { userId });
  if (status === 'REJECTED') emit(EVENTS.IDENTITY_REJECTED, { userId, reason });

  return mapUser(data, { admin: true });
}

/**
 * Admin hard-delete a listing in any status (including PUBLISHED).
 * Related likes/connections cascade in DB; payment_proofs.listing_id is SET NULL.
 */
async function deleteListing(listingId, adminId) {
  const { data: listing } = await supabase.from('listings').select('*').eq('id', listingId).maybeSingle();
  if (!listing) throw notFound('Listing not found');

  // Best-effort cleanup of Cloudinary images (ignore failures)
  const imgs = Array.isArray(listing.images) ? listing.images : [];
  for (const url of imgs) {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
      try {
        await destroyByUrl(url);
      } catch {
        /* ignore */
      }
    }
  }

  const { error } = await supabase.from('listings').delete().eq('id', listingId);
  if (error) throw error;

  await logAction(adminId, 'LISTING_DELETE', 'listing', listingId, {
    title: listing.title,
    status: listing.status,
    reference: listing.reference,
  });
  emit(EVENTS.LISTING_UPDATED, { listingId, deleted: true, sellerId: listing.seller_id });
  return { ok: true, id: listingId };
}

/**
 * Resolve image list for admin update: keep https URLs, upload data: URLs, drop local paths.
 */
async function resolveImages(rawImages, publicIdPrefix) {
  const images = [];
  for (const img of rawImages || []) {
    if (typeof img !== 'string' || !img) continue;
    if (img.startsWith('data:')) {
      const b64 = img.replace(/^data:image\/\w+;base64,/, '');
      const url = await uploadImage(Buffer.from(b64, 'base64'), {
        folder: 'estatepal/listings',
        publicId: `${publicIdPrefix}-${images.length}-${Date.now()}`,
      });
      images.push(url);
    } else if (/^https?:\/\//i.test(img)) {
      images.push(img);
    }
  }
  return images;
}

/**
 * Admin update listing fields and/or replace images.
 * Any status is allowed. Body fields are optional; only provided keys are patched.
 */
async function updateListing(listingId, adminId, body = {}) {
  const { data: listing } = await supabase.from('listings').select('*').eq('id', listingId).maybeSingle();
  if (!listing) throw notFound('Listing not found');

  const patch = {};

  if (body.title != null) patch.title = String(body.title).trim();
  if (body.description !== undefined) {
    patch.description = body.description ? String(body.description).trim() : null;
  }
  if (body.category != null) {
    if (!['LAND', 'SUGARCANE_PLANTATION', 'OTHER'].includes(body.category)) throw validation('Invalid category');
    patch.category = body.category;
  }
  if (body.transactionType != null) {
    if (!['SALE', 'LEASE'].includes(body.transactionType)) throw validation('Invalid transactionType');
    patch.transaction_type = body.transactionType;
  }
  if (body.acreage != null) patch.acreage = Number(body.acreage);
  if (body.unitPrice != null) patch.unit_price = Number(body.unitPrice);
  if (body.advertisedValueUGX != null) patch.advertised_value_ugx = Number(body.advertisedValueUGX);
  if (body.leaseYears !== undefined) {
    patch.lease_years = body.leaseYears != null ? Number(body.leaseYears) : null;
  }
  if (body.caneAgeMonths !== undefined) {
    patch.cane_age_months = body.caneAgeMonths != null ? Number(body.caneAgeMonths) : null;
  }
  if (body.harvests !== undefined) {
    patch.harvests = body.harvests != null ? Number(body.harvests) : null;
  }
  if (body.district != null) patch.district = String(body.district).trim();
  if (body.subcounty != null) patch.subcounty = String(body.subcounty).trim();
  if (body.customLocation !== undefined) {
    patch.custom_location = body.customLocation ? String(body.customLocation).trim() : null;
  }
  if (body.gps && typeof body.gps === 'object') {
    if (body.gps.latitude != null) patch.gps_lat = Number(body.gps.latitude);
    if (body.gps.longitude != null) patch.gps_lng = Number(body.gps.longitude);
  }
  if (body.ownership != null) {
    if (!['OWNER', 'BROKER'].includes(body.ownership)) throw validation('Invalid ownership');
    patch.ownership = body.ownership;
  }
  if (body.package != null) {
    if (!['STANDARD', 'PREMIUM'].includes(body.package)) throw validation('Invalid package');
    patch.package = body.package;
  }
  if (body.status != null) {
    const allowed = [
      'DRAFT',
      'AWAITING_PAYMENT',
      'PROOF_SUBMITTED',
      'UNDER_REVIEW',
      'PUBLISHED',
      'IN_DEAL',
      'PENDING_REAPPROVAL',
      'EXPIRED',
      'SOLD',
      'LEASED',
      'REJECTED',
      'UNAVAILABLE',
    ];
    if (!allowed.includes(body.status)) throw validation('Invalid status');
    patch.status = body.status;
    if (body.status === 'PUBLISHED' && !listing.published_at) {
      const expires = new Date();
      expires.setDate(expires.getDate() + config.listingExpiryDays);
      patch.published_at = new Date().toISOString();
      patch.expires_at = expires.toISOString();
    }
  }
  if (body.contactPhone != null) patch.contact_phone = String(body.contactPhone).trim();
  if (body.contactWhatsapp !== undefined) {
    patch.contact_whatsapp = body.contactWhatsapp ? String(body.contactWhatsapp).trim() : null;
  }
  if (body.contactName !== undefined) {
    patch.contact_name = body.contactName ? String(body.contactName).trim() : null;
  }
  if (body.rejectionReason !== undefined) {
    patch.rejection_reason = body.rejectionReason || null;
  }

  // Full image replace when `images` is provided (array of https URLs and/or data: URLs)
  if (Array.isArray(body.images)) {
    const prefix = listing.reference || listingId;
    const resolved = await resolveImages(body.images, prefix);
    if (resolved.length === 0) {
      throw validation('At least one valid image is required (https URL or base64 data URL)');
    }
    // Remove old Cloudinary assets that are no longer in the new set
    const oldImgs = Array.isArray(listing.images) ? listing.images : [];
    const keep = new Set(resolved);
    for (const url of oldImgs) {
      if (typeof url === 'string' && /^https?:\/\//i.test(url) && !keep.has(url)) {
        try {
          await destroyByUrl(url);
        } catch {
          /* ignore */
        }
      }
    }
    patch.images = resolved;
  }

  if (Object.keys(patch).length === 0) {
    throw validation('No fields to update');
  }

  const { data: updated, error } = await supabase
    .from('listings')
    .update(patch)
    .eq('id', listingId)
    .select('*')
    .single();
  if (error) throw error;

  const mapped = mapListing(updated, { isUnlocked: true, isOwner: true, hideOwnership: false });
  await logAction(adminId, 'LISTING_UPDATE', 'listing', listingId, {
    fields: Object.keys(patch),
  });
  emit(EVENTS.LISTING_UPDATED, {
    listing: mapped,
    listingId,
    sellerId: updated.seller_id,
  });

  return {
    ok: true,
    listing: {
      ...mapped,
      sellerPhone: undefined,
      sellerName: undefined,
      feeUGX: updated.fee_ugx,
    },
  };
}


/**
 * Admin: send engagement reminder push for published listing(s).
 * Marketing / re-engagement — "still available".
 */
async function sendListingReminder(listingId, adminId) {
  let query = supabase
    .from('listings')
    .select('*')
    .eq('status', 'PUBLISHED')
    .is('unavailable_at', null);

  if (listingId) {
    query = query.eq('id', listingId);
  } else {
    query = query.order('published_at', { ascending: false }).limit(20);
  }

  const { data, error } = await query;
  if (error) throw error;
  if (!data || !data.length) throw notFound('No published listings found');

  for (const row of data) {
    emit(EVENTS.LISTING_REMINDER, {
      listing: mapListing(row, { isUnlocked: true }),
      listingId: row.id,
      adminId,
    });
  }

  await logAction(adminId, 'LISTING_REMINDER', 'listing', listingId || 'batch', {
    count: data.length,
  });

  return { ok: true, sent: data.length };
}

/**
 * Admin only: reopen a listing that was marked unavailable.
 */
async function reopenListing(listingId, adminId) {
  const { data: listing } = await supabase.from('listings').select('*').eq('id', listingId).maybeSingle();
  if (!listing) throw notFound('Listing not found');
  if (!listing.unavailable_at) throw conflict('Listing is not marked unavailable');

  const { data: updated, error } = await supabase
    .from('listings')
    .update({
      status: 'PUBLISHED',
      unavailable_at: null,
      unavailable_reason: null,
      unavailable_by: null,
      published_at: listing.published_at || new Date().toISOString(),
    })
    .eq('id', listingId)
    .select('*')
    .single();
  if (error) throw error;

  await logAction(adminId, 'LISTING_REOPEN', 'listing', listingId, {});
  return mapListing(updated, { isUnlocked: true, isOwner: true });
}

/**
 * All contact/connection requests so admin can see them even before a proof exists.
 * connections has requester_id + listing_id only — seller is listings.seller_id.
 */
async function listConnections({ status, limit = 100 } = {}) {
  // Plain selects only — no nested embeds that depend on schema-cache relationships.
  // connections: listing_id + requester_id (no seller_id column on this table).
  let q = supabase
    .from('connections')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(limit);
  if (status) q = q.eq('status', status);
  const { data, error } = await q;
  if (error) throw error;

  const rows = data || [];
  if (!rows.length) return [];

  const listingIds = [...new Set(rows.map((r) => r.listing_id).filter(Boolean))];
  const requesterIds = [...new Set(rows.map((r) => r.requester_id).filter(Boolean))];
  const connIds = rows.map((r) => r.id);

  const [{ data: listings }, { data: requesters }, { data: proofs }] = await Promise.all([
    listingIds.length
      ? supabase
          .from('listings')
          .select('id, title, district, status, reference, seller_id')
          .in('id', listingIds)
      : Promise.resolve({ data: [] }),
    requesterIds.length
      ? supabase.from('users').select('id, name, phone').in('id', requesterIds)
      : Promise.resolve({ data: [] }),
    connIds.length
      ? supabase
          .from('payment_proofs')
          .select('id, connection_id, status, reference_code, created_at, amount_ugx')
          .in('connection_id', connIds)
          .order('created_at', { ascending: false })
      : Promise.resolve({ data: [] }),
  ]);

  const listingsById = {};
  for (const l of listings || []) listingsById[l.id] = l;

  const sellerIds = [...new Set((listings || []).map((l) => l.seller_id).filter(Boolean))];
  const sellersById = {};
  if (sellerIds.length) {
    const { data: sellers } = await supabase
      .from('users')
      .select('id, name, phone')
      .in('id', sellerIds);
    for (const s of sellers || []) sellersById[s.id] = s;
  }

  const usersById = {};
  for (const u of requesters || []) usersById[u.id] = u;

  const proofsByConn = {};
  for (const pr of proofs || []) {
    if (!proofsByConn[pr.connection_id]) proofsByConn[pr.connection_id] = pr;
  }

  return rows.map((r) => {
    const listing = listingsById[r.listing_id] || null;
    const requester = usersById[r.requester_id] || null;
    const seller = listing?.seller_id ? sellersById[listing.seller_id] || null : null;
    return {
      id: r.id,
      listingId: r.listing_id,
      listingTitle: listing?.title || '',
      listingDistrict: listing?.district || '',
      listingStatus: listing?.status || '',
      listingReference: listing?.reference || r.reference || '',
      status: r.status,
      feeUGX: r.fee_ugx != null ? Number(r.fee_ugx) : undefined,
      reference: r.reference || undefined,
      requester: requester
        ? { id: requester.id, name: requester.name, phone: requester.phone }
        : null,
      seller: seller ? { id: seller.id, name: seller.name, phone: seller.phone } : null,
      pendingProof: proofsByConn[r.id] || null,
      createdAt: r.created_at,
    };
  });
}

async function unlockConnection(connectionId, adminId, { note } = {}) {
  const { data: conn, error } = await supabase
    .from('connections')
    .select('*')
    .eq('id', connectionId)
    .maybeSingle();
  if (error) throw error;
  if (!conn) throw notFound('Connection not found');
  if (conn.status === 'UNLOCKED') return { ok: true, connection: conn, already: true };
  if (conn.status === 'REJECTED') throw conflict('Connection was rejected');
  if (conn.status === 'FAILED') throw conflict('Connection was marked failed — this buyer cannot be reconnected. They must not be unlocked again.');
  if (conn.status === 'EXPIRED') throw conflict('Connection chat window has expired');

  const now = new Date();
  const chatExpires = new Date(now);
  chatExpires.setDate(chatExpires.getDate() + 7);

  let listingTitle = '';
  let sellerId = null;
  if (conn.listing_id) {
    const { data: listing } = await supabase
      .from('listings')
      .select('title, seller_id')
      .eq('id', conn.listing_id)
      .maybeSingle();
    listingTitle = listing?.title || '';
    sellerId = listing?.seller_id || null;

    // Paid connect lock: hide from feed
    await supabase
      .from('listings')
      .update({
        status: 'IN_DEAL',
        feed_locked_at: now.toISOString(),
        feed_locked_by_connection_id: connectionId,
        active_connection_id: connectionId,
      })
      .eq('id', conn.listing_id);
  }

  const { data: updated, error: upErr } = await supabase
    .from('connections')
    .update({
      status: 'UNLOCKED',
      unlocked_at: now.toISOString(),
      chat_expires_at: chatExpires.toISOString(),
      feed_lock_reminded_at: null,
    })
    .eq('id', connectionId)
    .select('*')
    .single();
  if (upErr) throw upErr;

  await supabase
    .from('payment_proofs')
    .update({
      status: 'VERIFIED',
      reviewed_by: adminId,
      reviewed_at: now.toISOString(),
      note: note || 'Unlocked by admin',
    })
    .eq('connection_id', connectionId)
    .eq('status', 'PENDING');

  // Chat thread
  if (conn.listing_id && sellerId) {
    const { data: th } = await supabase
      .from('chat_threads')
      .select('id')
      .eq('connection_id', connectionId)
      .maybeSingle();
    if (!th) {
      await supabase.from('chat_threads').insert({
        listing_id: conn.listing_id,
        connection_id: connectionId,
        buyer_id: conn.requester_id,
        seller_id: sellerId,
        expires_at: chatExpires.toISOString(),
      });
    } else {
      await supabase
        .from('chat_threads')
        .update({ expires_at: chatExpires.toISOString(), closed_at: null })
        .eq('id', th.id);
    }
  }

  await logAction(adminId, 'CONNECTION_UNLOCK', 'connection', connectionId, { note });
  emit(EVENTS.CONNECTION_UNLOCKED, {
    connectionId,
    listingId: conn.listing_id,
    requesterId: conn.requester_id,
    sellerId,
    listingTitle,
    chatExpiresAt: chatExpires.toISOString(),
  });

  return { ok: true, connection: updated };
}

async function rejectConnection(connectionId, adminId, { reason } = {}) {
  const { data: conn } = await supabase.from('connections').select('*').eq('id', connectionId).maybeSingle();
  if (!conn) throw notFound('Connection not found');
  if (conn.status === 'UNLOCKED') throw conflict('Already unlocked — cannot reject');

  const { data: updated, error } = await supabase
    .from('connections')
    .update({ status: 'REJECTED' })
    .eq('id', connectionId)
    .select('*')
    .single();
  if (error) throw error;

  await supabase
    .from('payment_proofs')
    .update({
      status: 'REJECTED',
      reviewed_by: adminId,
      reviewed_at: new Date().toISOString(),
      note: reason || 'Rejected by admin',
    })
    .eq('connection_id', connectionId)
    .eq('status', 'PENDING');

  await logAction(adminId, 'CONNECTION_REJECT', 'connection', connectionId, { reason });
  emit(EVENTS.CONNECTION_REJECTED, {
    connectionId,
    requesterId: conn.requester_id,
    sellerId: null,
    reason,
  });

  return { ok: true, connection: updated };
}


async function renewListing(listingId, adminId, { days } = {}) {
  const { data: listing } = await supabase.from('listings').select('*').eq('id', listingId).maybeSingle();
  if (!listing) throw notFound('Listing not found');
  const n = Number(days) > 0 ? Number(days) : (config.listingExpiryDays || 30);
  const expires = new Date();
  expires.setDate(expires.getDate() + n);
  const { data: updated, error } = await supabase
    .from('listings')
    .update({
      status: 'PUBLISHED',
      renewed_at: new Date().toISOString(),
      published_at: listing.published_at || new Date().toISOString(),
      expires_at: expires.toISOString(),
      still_available_requested_at: null,
      lifecycle_reminder_15_sent_at: null,
      lifecycle_reminder_20_sent_at: null,
      lifecycle_reminder_25_sent_at: null,
      unavailable_at: null,
      unavailable_reason: null,
      feed_locked_at: null,
      active_connection_id: null,
    })
    .eq('id', listingId)
    .select('*')
    .single();
  if (error) throw error;
  await logAction(adminId, 'LISTING_RENEW', 'listing', listingId, { days: n });
  emit(EVENTS.LISTING_APPROVED, {
    listing: mapListing(updated, { isUnlocked: true, isOwner: true }),
    sellerId: updated.seller_id,
    listingId,
  });
  return mapListing(updated, { isUnlocked: true, isOwner: true });
}

async function unlockOwnerEdit(listingId, adminId) {
  const { data: listing } = await supabase.from('listings').select('*').eq('id', listingId).maybeSingle();
  if (!listing) throw notFound('Listing not found');
  const { data: updated, error } = await supabase
    .from('listings')
    .update({ owner_edit_unlocked_by_admin: true })
    .eq('id', listingId)
    .select('*')
    .single();
  if (error) throw error;
  await logAction(adminId, 'OWNER_EDIT_UNLOCK', 'listing', listingId, {});
  return mapListing(updated, { isUnlocked: true, isOwner: true });
}

async function unpublishListing(listingId, adminId, { reason } = {}) {
  const { data: listing } = await supabase.from('listings').select('*').eq('id', listingId).maybeSingle();
  if (!listing) throw notFound('Listing not found');
  const { data: updated, error } = await supabase
    .from('listings')
    .update({
      status: 'UNDER_REVIEW',
      feed_locked_at: null,
      active_connection_id: null,
    })
    .eq('id', listingId)
    .select('*')
    .single();
  if (error) throw error;
  await logAction(adminId, 'LISTING_UNPUBLISH', 'listing', listingId, { reason });
  emit(EVENTS.LISTING_UPDATED, { listingId, sellerId: listing.seller_id });
  return mapListing(updated, { isUnlocked: true, isOwner: true });
}

async function broadcastPush(adminId, { title, body, data }) {
  if (!title || !body) throw validation('title and body are required');
  await logAction(adminId, 'ADMIN_BROADCAST', 'system', null, { title, body });
  emit(EVENTS.ADMIN_BROADCAST, { title: String(title).slice(0, 80), body: String(body).slice(0, 200), data: data || {} });
  return { ok: true };
}

async function adminMarkConnectionFailed(connectionId, adminId, { reason } = {}) {
  const connections = require('../connections/service');
  return connections.markFailed(connectionId, adminId, { reason, isAdmin: true });
}

async function deleteConnection(connectionId, adminId) {
  const connections = require('../connections/service');
  const result = await connections.remove(connectionId, adminId, { isAdmin: true });
  await logAction(adminId, 'CONNECTION_DELETE', 'connection', connectionId, {});
  return result;
}


module.exports = {
  deleteConnection,
  dashboard,
  listPendingProofs,
  listListings,
  approveListing,
  rejectListing,
  deleteListing,
  updateListing,
  reviewProof,
  listUsers,
  listVerifications,
  setUserRole,
  setIdentityStatus,
  logAction,
  sendListingReminder,
  reopenListing,
  listConnections,
  unlockConnection,
  rejectConnection,
  renewListing,
  unlockOwnerEdit,
  unpublishListing,
  broadcastPush,
  adminMarkConnectionFailed,
};
