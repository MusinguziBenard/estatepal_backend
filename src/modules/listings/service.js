const { supabase } = require('../../db/supabase');
const config = require('../../config');
const { listingFee } = require('../../utils/money');
const { reference, referenceRetry } = require('../../utils/crypto');
const { mapListing } = require('../../utils/mappers');
const { notFound, forbidden, validation, conflict } = require('../../utils/errors');
const { emit, EVENTS } = require('../../events/bus');
const { uploadImage } = require('../../services/cloudinary');

const OWNER_EDIT_WINDOW_MS = 2 * 60 * 60 * 1000; // 2 hours
const PENDING_STATUSES = ['AWAITING_PAYMENT', 'PROOF_SUBMITTED', 'UNDER_REVIEW'];
const connectionsService = require('../connections/service');

async function unlockSetFor(userId) {
  if (!userId) return new Set();
  const { data } = await supabase
    .from('connections')
    .select('listing_id')
    .eq('requester_id', userId)
    .eq('status', 'UNLOCKED');
  return new Set((data || []).map((r) => r.listing_id));
}

async function likedSetFor(userId) {
  if (!userId) return new Set();
  const { data } = await supabase.from('listing_likes').select('listing_id').eq('user_id', userId);
  return new Set((data || []).map((r) => r.listing_id));
}

async function verifiedSellerSet(sellerIds) {
  const ids = [...new Set((sellerIds || []).filter(Boolean))];
  if (!ids.length) return new Set();
  const { data } = await supabase
    .from('users')
    .select('id')
    .in('id', ids)
    .eq('identity_verification_status', 'VERIFIED');
  return new Set((data || []).map((r) => r.id));
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function isHiddenFromFeed(row) {
  if (!row) return true;
  if (row.unavailable_at) return true;
  if (row.feed_locked_at) return true;
  if (!['PUBLISHED'].includes(row.status)) return true;
  return false;
}

function publicFilter(q) {
  // Only PUBLISHED and not feed-locked. feed_locked_at filtered in JS if column missing.
  let query = supabase
    .from('listings')
    .select('*', { count: 'exact' })
    .eq('status', 'PUBLISHED');

  if (q.district) query = query.eq('district', q.district);
  if (q.category) query = query.eq('category', q.category);
  if (q.transactionType) query = query.eq('transaction_type', q.transactionType);

  if (q.q) {
    const tokens = String(q.q).toLowerCase().trim().split(/\s+/).filter(Boolean);
    for (const t of tokens) {
      const pattern = `%${t}%`;
      query = query.or(
        `title.ilike.${pattern},district.ilike.${pattern},subcounty.ilike.${pattern},custom_location.ilike.${pattern},description.ilike.${pattern}`
      );
    }
  }

  // Near-you sort is applied in JS after fetch when lat/lng provided
  if (q.sort === 'near' && q.lat != null && q.lng != null) {
    query = query.order('published_at', { ascending: false, nullsFirst: false });
  } else {
    switch (q.sort) {
      case 'price_asc':
        query = query.order('advertised_value_ugx', { ascending: true });
        break;
      case 'price_desc':
        query = query.order('advertised_value_ugx', { ascending: false });
        break;
      case 'popular':
        query = query.order('likes_count', { ascending: false });
        break;
      default:
        query = query.order('published_at', { ascending: false, nullsFirst: false });
    }
  }

  return query;
}

async function list(filters, cursor, userId) {
  const page = config.pageSize;
  const offset = Number(cursor || 0) || 0;
  const nearMode = filters.sort === 'near' && filters.lat != null && filters.lng != null;

  // Fetch a wider window when sorting by distance so we can re-rank
  const fetchSize = nearMode ? Math.min(offset + page + 40, 120) : offset + page;

  let query = publicFilter(filters);
  query = query.range(0, fetchSize - 1);

  const { data, error, count } = await query;
  if (error) throw error;

  let rows = (data || []).filter((r) => !isHiddenFromFeed(r));

  if (nearMode) {
    const lat = Number(filters.lat);
    const lng = Number(filters.lng);
    rows = rows
      .map((r) => {
        const dist =
          r.gps_lat != null && r.gps_lng != null
            ? haversineKm(lat, lng, Number(r.gps_lat), Number(r.gps_lng))
            : Number.POSITIVE_INFINITY;
        return { r, dist };
      })
      .sort((a, b) => a.dist - b.dist)
      .map((x) => x.r);
  }

  const pageRows = rows.slice(offset, offset + page);
  const unlocked = await unlockSetFor(userId);
  const liked = await likedSetFor(userId);
  const verified = await verifiedSellerSet(pageRows.map((r) => r.seller_id));

  const items = pageRows.map((r) => {
    const mapped = mapListing(r, {
      isUnlocked: unlocked.has(r.id) || r.seller_id === userId,
      liked: liked.has(r.id),
      isOwner: r.seller_id === userId,
      sellerVerified: verified.has(r.seller_id),
    });
    if (nearMode && r.gps_lat != null && r.gps_lng != null) {
      mapped.distanceKm = Math.round(
        haversineKm(Number(filters.lat), Number(filters.lng), Number(r.gps_lat), Number(r.gps_lng)) * 10
      ) / 10;
    }
    return mapped;
  });

  return {
    items,
    nextCursor: pageRows.length === page ? String(offset + page) : null,
    total: count ?? null,
    sort: nearMode ? 'near' : filters.sort || 'newest',
  };
}

async function getById(id, userId) {
  const { data, error } = await supabase.from('listings').select('*').eq('id', id).maybeSingle();
  if (error) throw error;
  if (!data) throw notFound('Listing not found');

  if (userId && data.seller_id !== userId && data.status === 'PUBLISHED' && !isHiddenFromFeed(data)) {
    supabase
      .from('listings')
      .update({ views_count: (data.views_count || 0) + 1 })
      .eq('id', id)
      .then(() => {})
      .catch(() => {});
    emit(EVENTS.LISTING_VIEWED, {
      listingId: id,
      sellerId: data.seller_id,
      userId,
      title: data.title,
    });
  }

  const unlocked = await unlockSetFor(userId);
  const liked = await likedSetFor(userId);
  const verified = await verifiedSellerSet([data.seller_id]);
  return mapListing(data, {
    isUnlocked: unlocked.has(data.id) || data.seller_id === userId,
    liked: liked.has(data.id),
    isOwner: data.seller_id === userId,
    sellerVerified: verified.has(data.seller_id),
  });
}

async function mine(userId) {
  const { data, error } = await supabase
    .from('listings')
    .select('*')
    .eq('seller_id', userId)
    .order('created_at', { ascending: false });
  if (error) throw error;
  const rows = data || [];
  // Live inbox counts from connections table (stored requests_count can drift)
  let liveCounts = {};
  try {
    liveCounts = await connectionsService.countsByListingIds(rows.map((r) => r.id));
  } catch (e) {
    console.warn('[listings] mine live connection counts failed', e.message);
  }
  return rows.map((r) => {
    const mapped = mapListing(r, { isUnlocked: true, isOwner: true, liked: false });
    // Always prefer live connection rows. Missing key means zero (not the stale requests_count).
    mapped.requestsCount = liveCounts[r.id] || 0;
    return mapped;
  });
}

async function saved(userId) {
  const { data: likes } = await supabase
    .from('listing_likes')
    .select('listing_id')
    .eq('user_id', userId);
  const ids = (likes || []).map((l) => l.listing_id);
  if (!ids.length) return [];

  const { data, error } = await supabase
    .from('listings')
    .select('*')
    .in('id', ids)
    .eq('status', 'PUBLISHED');
  if (error) throw error;

  const unlocked = await unlockSetFor(userId);
  const rows = (data || []).filter((r) => !isHiddenFromFeed(r));
  const verified = await verifiedSellerSet(rows.map((r) => r.seller_id));
  return rows.map((r) =>
    mapListing(r, {
      isUnlocked: unlocked.has(r.id) || r.seller_id === userId,
      liked: true,
      isOwner: r.seller_id === userId,
      sellerVerified: verified.has(r.seller_id),
    })
  );
}

async function toggleLike(listingId, userId) {
  const { data: listing } = await supabase.from('listings').select('*').eq('id', listingId).maybeSingle();
  if (!listing) throw notFound('Listing not found');
  if (listing.status !== 'PUBLISHED' || isHiddenFromFeed(listing)) {
    throw conflict('Listing is not available');
  }

  const { data: existing } = await supabase
    .from('listing_likes')
    .select('user_id')
    .eq('user_id', userId)
    .eq('listing_id', listingId)
    .maybeSingle();

  if (existing) {
    await supabase.from('listing_likes').delete().eq('user_id', userId).eq('listing_id', listingId);
    await supabase
      .from('listings')
      .update({ likes_count: Math.max(0, (listing.likes_count || 1) - 1) })
      .eq('id', listingId);
    return { liked: false, likesCount: Math.max(0, (listing.likes_count || 1) - 1) };
  }

  await supabase.from('listing_likes').insert({ user_id: userId, listing_id: listingId });
  const newCount = (listing.likes_count || 0) + 1;
  await supabase.from('listings').update({ likes_count: newCount }).eq('id', listingId);

  emit(EVENTS.LISTING_LIKED, {
    listingId,
    sellerId: listing.seller_id,
    userId,
    title: listing.title,
  });

  return { liked: true, likesCount: newCount };
}

async function expressInterest(listingId, userId) {
  const { data: listing } = await supabase.from('listings').select('*').eq('id', listingId).maybeSingle();
  if (!listing) throw notFound('Listing not found');
  if (listing.status !== 'PUBLISHED' || isHiddenFromFeed(listing)) {
    throw conflict('Listing is not available');
  }
  if (listing.seller_id === userId) throw validation('Cannot mark interest on your own listing');

  const { error } = await supabase.from('listing_interests').upsert(
    { user_id: userId, listing_id: listingId },
    { onConflict: 'user_id,listing_id', ignoreDuplicates: true }
  );
  if (error) throw error;

  const newCount = (listing.interests_count || 0) + 1;
  await supabase.from('listings').update({ interests_count: newCount }).eq('id', listingId);

  emit(EVENTS.LISTING_INTERESTED, {
    listingId,
    sellerId: listing.seller_id,
    userId,
    title: listing.title,
  });

  return { interested: true, interestsCount: newCount };
}

async function resolveImages(draftImages, userId) {
  const images = [];
  const errors = [];
  for (const img of draftImages || []) {
    if (typeof img !== 'string' || !img) continue;
    // Accept data URLs (JPEG/PNG/WebP) and already-hosted HTTPS URLs — no dimension/glare checks
    if (img.startsWith('https://') || img.startsWith('http://')) {
      images.push(img);
      continue;
    }
    if (img.startsWith('data:')) {
      try {
        // Strip data URL header; accept image/jpeg, image/png, image/webp, image/*
        const b64 = img.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '');
        const buf = Buffer.from(b64, 'base64');
        if (!buf.length) {
          errors.push('empty image');
          continue;
        }
        const url = await uploadImage(buf, { folder: 'estatepal/listings' });
        if (url) images.push(url);
      } catch (err) {
        console.warn('[listings] image upload failed', err.message);
        errors.push(err.message || 'upload failed');
      }
      continue;
    }
  }
  if (images.length === 0 && errors.length > 0) {
    throw validation(
      'Photo upload failed. Please use a standard phone photo (JPEG, PNG, or WebP) and try again.'
    );
  }
  return images;
}

/**
 * Create listing. Reference is random — retries on rare unique collisions
 * (fixes listings_reference_key production errors).
 */
async function create(draft, userId) {
  const category = draft.category;
  if (!['LAND', 'SUGARCANE_PLANTATION', 'OTHER'].includes(category)) {
    throw validation('Invalid category');
  }

  const isOther = category === 'OTHER';
  let acreage = Number(draft.acreage);
  let unitPrice = Number(draft.unitPrice);
  let value = Number(draft.advertisedValueUGX);

  if (isOther) {
    // OTHER: single advertised price; acreage optional (default 1 for fee band)
    if (!Number.isFinite(value) || value <= 0) {
      if (Number.isFinite(unitPrice) && unitPrice > 0) {
        value = Math.round(unitPrice);
        acreage = 1;
      } else {
        throw validation('Price is required for this listing');
      }
    }
    if (!Number.isFinite(acreage) || acreage <= 0) acreage = 1;
    if (!Number.isFinite(unitPrice) || unitPrice <= 0) unitPrice = value;
  } else {
    if (!Number.isFinite(acreage) || acreage <= 0) throw validation('Invalid acreage');
    if (!Number.isFinite(unitPrice) || unitPrice <= 0) throw validation('Invalid unit price');
    value = Math.round(acreage * unitPrice);
  }

  const fee = listingFee(value, draft.package || 'STANDARD');

  let leaseYears = null;
  let caneAgeMonths = null;
  let harvests = null;
  if (draft.transactionType === 'LEASE') {
    leaseYears = draft.leaseYears != null ? Number(draft.leaseYears) : null;
  }
  if (category === 'SUGARCANE_PLANTATION') {
    caneAgeMonths = draft.caneAgeMonths != null ? Number(draft.caneAgeMonths) : null;
    if (draft.transactionType === 'LEASE') {
      harvests = draft.harvests != null ? Number(draft.harvests) : null;
    }
  }

  const images = await resolveImages(draft.images, userId);
  if (images.length === 0) {
    throw validation('At least one photo is required. Please upload again and retry.');
  }

  const { data: seller } = await supabase.from('users').select('name, phone').eq('id', userId).single();

  const baseRow = {
    seller_id: userId,
    title: String(draft.title).trim(),
    description: draft.description ? String(draft.description).trim() || null : null,
    category,
    transaction_type: draft.transactionType || 'SALE',
    acreage,
    advertised_value_ugx: value,
    unit_price: unitPrice,
    lease_years: leaseYears,
    cane_age_months: caneAgeMonths,
    harvests,
    district: draft.district,
    subcounty: draft.subcounty || draft.district,
    custom_location: draft.customLocation || null,
    gps_lat: draft.gps?.latitude ?? null,
    gps_lng: draft.gps?.longitude ?? null,
    images,
    status: 'AWAITING_PAYMENT',
    ownership: draft.ownership || 'OWNER',
    package: draft.package || 'STANDARD',
    fee_ugx: fee,
    contact_name: seller?.name || 'Seller',
    contact_phone: draft.phone,
    contact_whatsapp: draft.whatsapp || draft.phone,
  };

  // Retry insert on rare reference collision
  let data = null;
  let lastError = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const ref = attempt === 0 ? reference('LST') : referenceRetry('LST');
    const row = { ...baseRow, reference: ref };
    const result = await supabase.from('listings').insert(row).select('*').single();
    if (!result.error) {
      data = result.data;
      break;
    }
    lastError = result.error;
    // Unique violation on reference → retry; anything else → fail
    const code = result.error.code || '';
    const msg = String(result.error.message || '');
    if (code === '23505' || msg.includes('listings_reference_key') || msg.includes('duplicate key')) {
      console.warn('[listings] reference collision, retrying', ref);
      continue;
    }
    throw result.error;
  }
  if (!data) {
    console.error('[listings] create failed after retries', lastError);
    throw validation('Could not create listing. Please try again in a moment.');
  }

  const mapped = mapListing(data, { isUnlocked: true, isOwner: true });
  emit(EVENTS.LISTING_CREATED, { listing: mapped, sellerId: userId, listingId: data.id });

  return { ...mapped, reference: data.reference, feeUGX: fee };
}

/**
 * Owner edit: only while pending approval AND within 2 hours of create,
 * unless admin unlocked editing.
 */
async function ownerUpdate(listingId, userId, body = {}) {
  const { data: listing } = await supabase.from('listings').select('*').eq('id', listingId).maybeSingle();
  if (!listing) throw notFound('Listing not found');
  if (listing.seller_id !== userId) throw forbidden('Only the owner can edit this listing');
  if (listing.unavailable_at) throw conflict('This listing is unavailable and cannot be edited');

  const adminUnlocked = !!listing.owner_edit_unlocked_by_admin;
  const pending = PENDING_STATUSES.includes(listing.status);
  const withinWindow = Date.now() - new Date(listing.created_at).getTime() <= OWNER_EDIT_WINDOW_MS;

  if (!adminUnlocked) {
    if (!pending) {
      throw forbidden('Editing is only allowed before admin approval.');
    }
    if (!withinWindow) {
      throw forbidden('Edit window closed. You can only edit within 2 hours of posting, while pending approval.');
    }
  }

  const patch = { last_owner_edit_at: new Date().toISOString() };

  if (body.title != null) patch.title = String(body.title).trim();
  if (body.description !== undefined) {
    patch.description = body.description ? String(body.description).trim() : null;
  }
  if (body.acreage != null) patch.acreage = Number(body.acreage);
  if (body.unitPrice != null) patch.unit_price = Number(body.unitPrice);
  if (body.advertisedValueUGX != null) patch.advertised_value_ugx = Number(body.advertisedValueUGX);
  if (body.acreage != null || body.unitPrice != null) {
    const a = patch.acreage != null ? patch.acreage : Number(listing.acreage);
    const u = patch.unit_price != null ? patch.unit_price : Number(listing.unit_price);
    if (listing.category !== 'OTHER') {
      patch.advertised_value_ugx = Math.round(a * u);
    }
  }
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
  if (body.phone != null) patch.contact_phone = String(body.phone).trim();
  if (body.whatsapp != null) patch.contact_whatsapp = String(body.whatsapp).trim();

  if (Array.isArray(body.images) && body.images.length > 0) {
    const images = await resolveImages(body.images, userId);
    if (images.length) patch.images = images;
  }

  // Clear admin unlock after one successful edit
  if (adminUnlocked) patch.owner_edit_unlocked_by_admin = false;

  const { data: updated, error } = await supabase
    .from('listings')
    .update(patch)
    .eq('id', listingId)
    .select('*')
    .single();
  if (error) throw error;

  const mapped = mapListing(updated, { isUnlocked: true, isOwner: true });
  emit(EVENTS.LISTING_UPDATED, {
    listing: mapped,
    listingId,
    sellerId: userId,
    byOwner: true,
  });

  return mapped;
}

async function markUnavailable(listingId, userId, { reason = 'SOLD' } = {}) {
  const allowed = ['SOLD', 'LEASED', 'OTHER'];
  const why = allowed.includes(String(reason).toUpperCase()) ? String(reason).toUpperCase() : 'OTHER';

  const { data: listing } = await supabase.from('listings').select('*').eq('id', listingId).maybeSingle();
  if (!listing) throw notFound('Listing not found');
  if (listing.seller_id !== userId) throw forbidden('Only the owner can mark this listing unavailable');
  if (listing.unavailable_at) throw conflict('Listing is already unavailable');

  const statusMap = { SOLD: 'SOLD', LEASED: 'LEASED', OTHER: 'UNAVAILABLE' };
  const newStatus = statusMap[why] || 'UNAVAILABLE';

  const { data: updated, error } = await supabase
    .from('listings')
    .update({
      status: newStatus,
      unavailable_at: new Date().toISOString(),
      unavailable_reason: why,
      unavailable_by: userId,
      feed_locked_at: null,
      active_connection_id: null,
    })
    .eq('id', listingId)
    .select('*')
    .single();
  if (error) throw error;

  // Close open chat threads for this listing
  const { data: threads } = await supabase
    .from('chat_threads')
    .select('id, buyer_id, seller_id')
    .eq('listing_id', listingId)
    .is('closed_at', null);

  if (threads && threads.length) {
    await supabase
      .from('chat_threads')
      .update({
        closed_at: new Date().toISOString(),
        closed_reason: 'LISTING_UNAVAILABLE',
      })
      .eq('listing_id', listingId)
      .is('closed_at', null);

    for (const t of threads) {
      emit(EVENTS.CHAT_THREAD_CLOSED, {
        threadId: t.id,
        listingId,
        buyerId: t.buyer_id,
        sellerId: t.seller_id,
      });
    }
  }

  emit(EVENTS.LISTING_MARKED_UNAVAILABLE, {
    listingId,
    sellerId: userId,
    reason: why,
    listing: mapListing(updated, { isUnlocked: true, isOwner: true }),
  });

  return mapListing(updated, { isUnlocked: true, isOwner: true });
}

/** Owner confirms still available → flags for admin renewal (extends 30-day window after admin renew) */
async function confirmStillAvailable(listingId, userId) {
  const { data: listing } = await supabase.from('listings').select('*').eq('id', listingId).maybeSingle();
  if (!listing) throw notFound('Listing not found');
  if (listing.seller_id !== userId) throw forbidden('Only the owner can confirm availability');
  if (listing.unavailable_at) throw conflict('Listing is unavailable');
  if (!['PUBLISHED', 'IN_DEAL', 'EXPIRED'].includes(listing.status)) {
    throw conflict('Only active or recently expired listings can be confirmed as still available');
  }

  const { data: updated, error } = await supabase
    .from('listings')
    .update({ still_available_requested_at: new Date().toISOString() })
    .eq('id', listingId)
    .select('*')
    .single();
  if (error) throw error;

  emit(EVENTS.LISTING_STILL_AVAILABLE, {
    listingId,
    sellerId: userId,
    title: listing.title,
  });

  return mapListing(updated, { isUnlocked: true, isOwner: true });
}

async function similar(id, userId) {
  const { data: base } = await supabase.from('listings').select('*').eq('id', id).maybeSingle();
  if (!base) return [];

  const { data } = await supabase
    .from('listings')
    .select('*')
    .eq('status', 'PUBLISHED')
    .neq('id', id)
    .or(`district.eq.${base.district},category.eq.${base.category}`)
    .limit(8);

  const unlocked = await unlockSetFor(userId);
  const liked = await likedSetFor(userId);
  const rows = (data || []).filter((r) => !isHiddenFromFeed(r)).slice(0, 4);
  const verified = await verifiedSellerSet(rows.map((r) => r.seller_id));
  return rows.map((r) =>
    mapListing(r, {
      isUnlocked: unlocked.has(r.id) || r.seller_id === userId,
      liked: liked.has(r.id),
      isOwner: r.seller_id === userId,
      sellerVerified: verified.has(r.seller_id),
    })
  );
}

module.exports = {
  list,
  getById,
  mine,
  saved,
  toggleLike,
  expressInterest,
  create,
  ownerUpdate,
  markUnavailable,
  confirmStillAvailable,
  similar,
  isHiddenFromFeed,
};
