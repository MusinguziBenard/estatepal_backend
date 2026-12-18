/**
 * Map DB rows -> frontend API shapes. Field names here are deliberately matched
 * 1:1 to the mobile app's src/api/types.ts — do not rename without updating both.
 */

/**
 * @param {object} row
 * @param {{ admin?: boolean }} opts  admin sees extra fields never sent to a normal user
 *   (ID photo URL, rejection reason, submission timestamp). Never included otherwise.
 */
function mapUser(row, opts = {}) {
  if (!row) return null;
  const avatarUpdatedAt = row.profile_picture_updated_at || null;
  const hasAvatar = !!(row.profile_picture_url && String(row.profile_picture_url).trim());
  const verified = row.identity_verification_status === 'VERIFIED';
  // Missing photo → always allow first upload (verified or not).
  // Existing photo → 5‑month cooldown for unverified only; verified cannot replace.
  let canUpdateAvatar = false;
  if (!hasAvatar) {
    canUpdateAvatar = true;
  } else if (!verified) {
    if (avatarUpdatedAt) {
      const elapsed = Date.now() - new Date(avatarUpdatedAt).getTime();
      canUpdateAvatar = elapsed >= 5 * 30 * 24 * 60 * 60 * 1000;
    } else {
      // Has a photo from before timestamps existed — treat as already used.
      canUpdateAvatar = false;
    }
  }

  const base = {
    id: row.id,
    phone: row.phone,
    email: row.email || undefined,
    name: row.name || undefined,
    avatarUrl: row.profile_picture_url || undefined,
    avatarUpdatedAt: avatarUpdatedAt || undefined,
    canUpdateAvatar,
    pendingPhone: row.pending_phone || undefined,
    role: row.role,
    emailVerified: !!row.email_verified_at,
    phoneVerified: !!row.phone_verified_at,
    identityVerificationStatus: row.identity_verification_status,
    pushEnabled: row.notifications_enabled !== false,
    acceptedTermsAt: row.accepted_terms_at || undefined,
  };
  if (opts.admin) {
    return {
      ...base,
      idPhotoUrl: row.id_photo_url || undefined,
      idFullName: row.id_full_name || undefined,
      idSubmittedAt: row.id_submitted_at || undefined,
      identityRejectionReason: row.identity_rejection_reason || undefined,
    };
  }
  return base;
}

/**
 * @param {object} row
 * @param {{ isUnlocked?: boolean, liked?: boolean, hideOwnership?: boolean }} opts
 */
function mapListing(row, opts = {}) {
  if (!row) return null;
  const isUnlocked = !!opts.isUnlocked;
  const hideOwnership = opts.hideOwnership !== false && !isUnlocked && !opts.isOwner;

  const listing = {
    id: row.id,
    sellerId: row.seller_id,
    title: row.title,
    description: row.description || undefined,
    category: row.category,
    transactionType: row.transaction_type,
    acreage: Number(row.acreage),
    advertisedValueUGX: Number(row.advertised_value_ugx),
    unitPrice: row.unit_price != null ? Number(row.unit_price) : undefined,
    leaseYears: row.lease_years != null ? Number(row.lease_years) : undefined,
    caneAgeMonths: row.cane_age_months != null ? Number(row.cane_age_months) : undefined,
    harvests: row.harvests != null ? Number(row.harvests) : undefined,
    district: row.district,
    subcounty: row.subcounty,
    customLocation: row.custom_location || undefined,
    gps: row.gps_lat != null && row.gps_lng != null
      ? { latitude: row.gps_lat, longitude: row.gps_lng }
      : undefined,
    images: Array.isArray(row.images) ? row.images : [],
    status: row.status,
    isUnlocked,
    ownership: hideOwnership ? undefined : row.ownership,
    package: row.package || undefined,
    feeUGX: row.fee_ugx != null ? Number(row.fee_ugx) : undefined,
    reference: row.reference || undefined,
    likes: row.likes_count ?? 0,
    liked: !!opts.liked,
    requestsCount: row.requests_count ?? 0,
    views: row.views_count ?? undefined,
    interests: row.interests_count ?? 0,
    interestsCount: row.interests_count ?? 0,
    unavailableAt: row.unavailable_at || undefined,
    feedLockedAt: row.feed_locked_at || undefined,
    expiresAt: row.expires_at || undefined,
    renewedAt: row.renewed_at || undefined,
    stillAvailableRequestedAt: row.still_available_requested_at || undefined,
    unavailableReason: row.unavailable_reason || undefined,
    publishedAt: row.published_at || undefined,
    createdAt: row.created_at || undefined,
    canOwnerEdit: false, // computed by caller if needed
    isOwner: !!opts.isOwner,
    sellerVerified:
      opts.sellerVerified != null
        ? !!opts.sellerVerified
        : row.seller_verified === true ||
          row.identity_verification_status === 'VERIFIED' ||
          row.users?.identity_verification_status === 'VERIFIED' ||
          false,
  };

  if (opts.isOwner && row.created_at && !row.unavailable_at) {
    const created = new Date(row.created_at).getTime();
    const windowMs = 2 * 60 * 60 * 1000;
    const pending = ['AWAITING_PAYMENT', 'PROOF_SUBMITTED', 'UNDER_REVIEW'].includes(row.status);
    const within = Date.now() - created <= windowMs;
    listing.canOwnerEdit = !!row.owner_edit_unlocked_by_admin || (pending && within);
    listing.editWindowEndsAt = pending
      ? new Date(created + windowMs).toISOString()
      : undefined;
  }

  if (isUnlocked && row.contact_phone) {
    listing.contact = {
      name: row.contact_name || 'Seller',
      phone: row.contact_phone,
      whatsapp: row.contact_whatsapp || row.contact_phone,
    };
  }

  return listing;
}

function mapConnection(row, direction, listingTitle) {
  return {
    id: row.id,
    listingId: row.listing_id,
    listingTitle: listingTitle || row.listing_title || '',
    reference: row.reference,
    status: row.status,
    feeUGX: row.fee_ugx,
    requesterName: direction === 'SENT' ? 'You' : (row.requester_name || 'Buyer'),
    requesterPhone: row.requester_phone || '',
    createdAt: row.created_at,
    unlockedAt: row.unlocked_at || undefined,
    chatExpiresAt: row.chat_expires_at || undefined,
    failedAt: row.failed_at || undefined,
    direction,
  };
}

module.exports = { mapUser, mapListing, mapConnection };
