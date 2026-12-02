const { supabase } = require('../../db/supabase');
const config = require('../../config');
const { listingFee } = require('../../utils/money');
const { reference } = require('../../utils/crypto');
const { mapListing } = require('../../utils/mappers');
const { notFound, forbidden, validation, conflict } = require('../../utils/errors');
const { emit, EVENTS } = require('../../events/bus');
const { uploadImage } = require('../../services/cloudinary');

const OWNER_EDIT_WINDOW_MS = 2 * 60 * 60 * 1000; // 2 hours

async function nextSeq() {
  const { count } = await supabase.from('listings').select('*', { count: 'exact', head: true });
  return (count || 0) + 100;
}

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

/** Seller ids whose identity is VERIFIED — used for feed verified badge. */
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

function publicFilter(q) {
  // Live published listings. unavailable_at is filtered in JS so the feed still works
  // if the v5 migration has not been applied yet (missing column must not break the API).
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

  return query;
}

async function list(filters, cursor, userId) {
  const page = config.pageSize;
  const offset = Number(cursor || 0) || 0;

  let query = publicFilter(filters);
  query = query.range(offset, offset + page - 1);

  const { data, error, count } = await query;
  if (error) throw error;

  // Hide sold/unavailable even if DB column is missing (row.unavailable_at === undefined → keep)
  const rows = (data || []).filter((r) => !r.unavailable_at);

  const unlocked = await unlockSetFor(userId);
  const liked = await likedSetFor(userId);
  const verified = await verifiedSellerSet(rows.map((r) => r.seller_id));

  const items = rows.map((r) =>
    mapListing(r, {
      isUnlocked: unlocked.has(r.id) || r.seller_id === userId,
      liked: liked.has(r.id),
      isOwner: r.seller_id === userId,
      sellerVerified: verified.has(r.seller_id),
    })
  );

  return {
    items,
    nextCursor: data && data.length === page ? String(offset + page) : null,
    total: count ?? null,
  };
}

async function getById(id, userId) {
  const { data, error } = await supabase.from('listings').select('*').eq('id', id).maybeSingle();
  if (error) throw error;
  if (!data) throw notFound('Listing not found');

  // Soft view tracking (non-owner)
  if (userId && data.seller_id !== userId && data.status === 'PUBLISHED' && !data.unavailable_at) {
    // fire-and-forget increment + event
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
  return (data || []).map((r) => mapListing(r, { isUnlocked: true, isOwner: true, liked: false }));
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
  const rows = (data || []).filter((r) => !r.unavailable_at);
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
  if (listing.status !== 'PUBLISHED' || listing.unavailable_at) {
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

/** Soft interest — does not unlock contact, just engagement signal */
async function expressInterest(listingId, userId) {
  const { data: listing } = await supabase.from('listings').select('*').eq('id', listingId).maybeSingle();
  if (!listing) throw notFound('Listing not found');
  if (listing.status !== 'PUBLISHED' || listing.unavailable_at) {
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

async function create(draft, userId) {
  const acreage = Number(draft.acreage);
  const unitPrice = Number(draft.unitPrice);
  const value = Math.round(acreage * unitPrice);
  if (!Number.isFinite(acreage) || acreage <= 0) throw validation('Invalid acreage');
  if (!Number.isFinite(unitPrice) || unitPrice <= 0) throw validation('Invalid unit price');

  const fee = listingFee(value, draft.package || 'STANDARD');
  const seq = await nextSeq();
  const ref = reference('LST', seq);

  let leaseYears = null;
  let caneAgeMonths = null;
  let harvests = null;
  if (draft.transactionType === 'LEASE') {
    leaseYears = draft.leaseYears != null ? Number(draft.leaseYears) : null;
  }
  if (draft.category === 'SUGARCANE_PLANTATION') {
    caneAgeMonths = draft.caneAgeMonths != null ? Number(draft.caneAgeMonths) : null;
    if (draft.transactionType === 'LEASE') {
      harvests = draft.harvests != null ? Number(draft.harvests) : null;
    }
  }

  const images = [];
  for (const img of draft.images || []) {
    if (typeof img === 'string' && (img.startsWith('data:') || img.startsWith('https://'))) {
      try {
        const url = await uploadImage(img, `listings/${userId}`);
        images.push(url);
      } catch (err) {
        console.warn('[listings] image upload failed', err.message);
      }
    } else {
      console.warn('[listings] skipping non-uploadable image path:', String(img).slice(0, 80));
    }
  }
  if (images.length === 0) {
    throw validation('At least one uploadable image is required (base64 data URL or https URL)');
  }

  const row = {
    seller_id: userId,
    title: draft.title,
    description: draft.description ? String(draft.description).trim() || null : null,
    category: draft.category,
    transaction_type: draft.transactionType,
    acreage,
    advertised_value_ugx: value,
    unit_price: unitPrice,
    lease_years: leaseYears,
    cane_age_months: draft.category === 'SUGARCANE_PLANTATION' ? caneAgeMonths : null,
    harvests: draft.category === 'SUGARCANE_PLANTATION' && draft.transactionType === 'LEASE' ? harvests : null,
    district: draft.district,
    subcounty: draft.subcounty,
    custom_location: draft.customLocation || null,
    gps_lat: draft.gps?.latitude ?? null,
    gps_lng: draft.gps?.longitude ?? null,
    images,
    status: 'AWAITING_PAYMENT',
    ownership: draft.ownership || 'OWNER',
    package: draft.package || 'STANDARD',
    fee_ugx: fee,
    reference: ref,
    contact_name: null,
    contact_phone: draft.phone,
    contact_whatsapp: draft.whatsapp || draft.phone,
  };

  const { data: seller } = await supabase.from('users').select('name, phone').eq('id', userId).single();
  row.contact_name = seller?.name || 'Seller';

  const { data, error } = await supabase.from('listings').insert(row).select('*').single();
  if (error) throw error;

  const mapped = mapListing(data, { isUnlocked: true, isOwner: true });
  emit(EVENTS.LISTING_CREATED, { listing: mapped, sellerId: userId, listingId: data.id });

  return { ...mapped, reference: ref, feeUGX: fee };
}

/**
 * Owner may edit within 2 hours of posting.
 * Allowed fields are limited; status / fee / reference cannot be changed here.
 */
async function ownerUpdate(listingId, userId, body = {}) {
  const { data: listing } = await supabase.from('listings').select('*').eq('id', listingId).maybeSingle();
  if (!listing) throw notFound('Listing not found');
  if (listing.seller_id !== userId) throw forbidden('Only the owner can edit this listing');
  if (listing.unavailable_at) throw conflict('This listing is unavailable and cannot be edited');

  const created = new Date(listing.created_at).getTime();
  if (Date.now() - created > OWNER_EDIT_WINDOW_MS) {
    throw forbidden('Edit window closed. You can only edit within 2 hours of posting.');
  }

  // Disallow edit once past certain statuses if desired; allow while still in pipeline or published
  if (['REJECTED', 'EXPIRED', 'SOLD', 'LEASED', 'UNAVAILABLE'].includes(listing.status)) {
    throw conflict(`Cannot edit a listing in status ${listing.status}`);
  }

  const patch = { last_owner_edit_at: new Date().toISOString() };

  if (body.title != null) patch.title = String(body.title).trim();
  if (body.description !== undefined) {
    patch.description = body.description ? String(body.description).trim() : null;
  }
  if (body.acreage != null) patch.acreage = Number(body.acreage);
  if (body.unitPrice != null) patch.unit_price = Number(body.unitPrice);
  if (body.acreage != null || body.unitPrice != null) {
    const a = patch.acreage != null ? patch.acreage : Number(listing.acreage);
    const u = patch.unit_price != null ? patch.unit_price : Number(listing.unit_price);
    patch.advertised_value_ugx = Math.round(a * u);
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

  // Optional image replacement (same rules as create)
  if (Array.isArray(body.images) && body.images.length > 0) {
    const images = [];
    for (const img of body.images.slice(0, 5)) {
      if (typeof img === 'string' && (img.startsWith('data:') || img.startsWith('https://'))) {
        try {
          const url = await uploadImage(img, `listings/${userId}`);
          images.push(url);
        } catch (err) {
          console.warn('[listings] edit image upload failed', err.message);
        }
      } else if (typeof img === 'string' && img.startsWith('https://')) {
        images.push(img);
      }
    }
    if (images.length) patch.images = images;
  }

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

/**
 * Owner marks listing unavailable (sold / leased / other).
 * Permanent for the owner — only admin can reverse.
 * Closes all chat threads for this listing.
 */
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
    })
    .eq('id', listingId)
    .select('*')
    .single();
  if (error) throw error;

  // Close all open chat threads for this listing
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
  const rows = (data || []).filter((r) => !r.unavailable_at).slice(0, 4);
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
  similar,
};
