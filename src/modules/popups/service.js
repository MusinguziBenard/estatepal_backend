/**
 * Admin-controlled in-app pop-ups / announcements.
 * Additive v7 module — does not alter existing listing/auth/payment flows.
 */
const { supabase } = require('../../db/supabase');
const { notFound, validation, conflict } = require('../../utils/errors');

const PRESET_TYPES = [
  'app_update',
  'in_app_navigation',
  'terms_policy',
  'promo_campaign',
  'custom',
];
const PRIMARY_ACTIONS = ['in_app_route', 'external_url', 'play_store_update', 'dismiss_only'];
const SECONDARY_ACTIONS = ['dismiss_only', 'in_app_route', 'external_url'];
const AUDIENCES = ['all', 'owners', 'buyers'];
const FREQUENCIES = ['once_per_user', 'once_per_version', 'every_open_until_dismissed'];

/** Parse "1.2.3" / "1.2" / "1" into [major, minor, patch] numbers. */
function parseSemver(v) {
  if (v == null || v === '') return null;
  const parts = String(v)
    .trim()
    .replace(/^v/i, '')
    .split(/[.+-]/)
    .map((p) => parseInt(p, 10))
    .filter((n) => !Number.isNaN(n));
  if (!parts.length) return null;
  while (parts.length < 3) parts.push(0);
  return parts.slice(0, 3);
}

/** Compare two semantic versions. Returns -1, 0, or 1. */
function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  for (let i = 0; i < 3; i++) {
    if (pa[i] < pb[i]) return -1;
    if (pa[i] > pb[i]) return 1;
  }
  return 0;
}

function mapPopup(row) {
  if (!row) return null;
  return {
    id: row.id,
    presetType: row.preset_type,
    title: row.title,
    body: row.body,
    imageUrl: row.image_url || undefined,
    learnMoreText: row.learn_more_text || undefined,
    learnMoreUrl: row.learn_more_url || undefined,
    primaryButtonText: row.primary_button_text,
    primaryActionType: row.primary_action_type,
    primaryActionTarget: row.primary_action_target || undefined,
    secondaryButtonText: row.secondary_button_text || undefined,
    secondaryActionType: row.secondary_action_type || undefined,
    secondaryActionTarget: row.secondary_action_target || undefined,
    targetAudience: row.target_audience,
    minRequiredVersion: row.min_required_version || undefined,
    latestVersion: row.latest_version || undefined,
    isBlocking: !!row.is_blocking,
    frequency: row.frequency,
    isActive: !!row.is_active,
    expiresAt: row.expires_at || undefined,
    priority: row.priority ?? 0,
    createdBy: row.created_by || undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Does this pop-up apply given the client's installed version?
 * - app_update / version fields:
 *   - If min_required_version set and installed < min → include (forced).
 *   - Else if latest_version set and installed < latest → include (optional).
 *   - Else if neither version field set → include (non-versioned prompt).
 *   - Else installed is current enough → exclude.
 * - Non-versioned presets always include when version fields are empty.
 */
function matchesVersion(popup, installedVersion) {
  const min = popup.min_required_version;
  const latest = popup.latest_version;
  if (!min && !latest) return true;
  if (!installedVersion) {
    // No version from client: only show if there is a forced-update floor,
    // or show non-versioned prompts. Prefer showing forced updates.
    return !!min;
  }
  if (min && compareSemver(installedVersion, min) < 0) return true;
  if (latest && compareSemver(installedVersion, latest) < 0) {
    // Optional update band: min <= installed < latest (or no min)
    if (!min || compareSemver(installedVersion, min) >= 0) return true;
  }
  return false;
}

/**
 * Determine whether user is an "owner" (has any listing) or "buyer" (has any connection request).
 * Cached per request by the caller when needed.
 */
async function resolveAudienceFlags(userId) {
  if (!userId) return { isOwner: false, isBuyer: false };
  const [listingsRes, connectionsRes] = await Promise.all([
    supabase.from('listings').select('id', { count: 'exact', head: true }).eq('seller_id', userId).limit(1),
    supabase
      .from('connections')
      .select('id', { count: 'exact', head: true })
      .eq('requester_id', userId)
      .limit(1),
  ]);
  return {
    isOwner: (listingsRes.count || 0) > 0,
    isBuyer: (connectionsRes.count || 0) > 0,
  };
}

function audienceMatches(targetAudience, flags) {
  if (targetAudience === 'all') return true;
  if (targetAudience === 'owners') return !!flags.isOwner;
  if (targetAudience === 'buyers') return !!flags.isBuyer;
  return true;
}

/**
 * GET active pop-up for the current user / device.
 * Returns the single highest-priority matching active pop-up, or null.
 *
 * @param {{ userId?: string, installedVersion?: string }} opts
 */
async function getActive({ userId, installedVersion } = {}) {
  const now = new Date().toISOString();
  let query = supabase
    .from('popups')
    .select('*')
    .eq('is_active', true)
    .order('is_blocking', { ascending: false })
    .order('priority', { ascending: false })
    .order('created_at', { ascending: false })
    .limit(40);

  const { data, error } = await query;
  if (error) throw error;
  if (!data || !data.length) return null;

  // Filter expired client-side (Supabase or-filter is awkward for null OR > now)
  const candidates = data.filter((p) => !p.expires_at || p.expires_at > now);
  if (!candidates.length) return null;

  let flags = { isOwner: false, isBuyer: false };
  const needsAudience = candidates.some((p) => p.target_audience !== 'all');
  if (needsAudience && userId) {
    flags = await resolveAudienceFlags(userId);
  }

  for (const row of candidates) {
    if (!audienceMatches(row.target_audience, flags)) continue;
    if (!matchesVersion(row, installedVersion)) continue;
    return mapPopup(row);
  }
  return null;
}

/** Admin: list all pop-ups (active + inactive), newest first. */
async function listAll({ limit = 100, activeOnly } = {}) {
  let query = supabase
    .from('popups')
    .select('*')
    .order('priority', { ascending: false })
    .order('created_at', { ascending: false })
    .limit(limit);
  if (activeOnly === true) query = query.eq('is_active', true);
  if (activeOnly === false) query = query.eq('is_active', false);
  const { data, error } = await query;
  if (error) throw error;
  return (data || []).map(mapPopup);
}

async function getById(id) {
  const { data, error } = await supabase.from('popups').select('*').eq('id', id).maybeSingle();
  if (error) throw error;
  if (!data) throw notFound('Pop-up not found');
  return mapPopup(data);
}

function normalizeBody(body) {
  const out = {};
  if (body.presetType != null) out.preset_type = body.presetType;
  if (body.preset_type != null) out.preset_type = body.preset_type;
  if (body.title != null) out.title = String(body.title).trim();
  if (body.body != null) out.body = String(body.body).trim();
  if (body.imageUrl !== undefined) out.image_url = body.imageUrl || null;
  if (body.image_url !== undefined) out.image_url = body.image_url || null;
  if (body.learnMoreText !== undefined) out.learn_more_text = body.learnMoreText || null;
  if (body.learn_more_text !== undefined) out.learn_more_text = body.learn_more_text || null;
  if (body.learnMoreUrl !== undefined) out.learn_more_url = body.learnMoreUrl || null;
  if (body.learn_more_url !== undefined) out.learn_more_url = body.learn_more_url || null;
  if (body.primaryButtonText != null) out.primary_button_text = body.primaryButtonText;
  if (body.primary_button_text != null) out.primary_button_text = body.primary_button_text;
  if (body.primaryActionType != null) out.primary_action_type = body.primaryActionType;
  if (body.primary_action_type != null) out.primary_action_type = body.primary_action_type;
  if (body.primaryActionTarget !== undefined) out.primary_action_target = body.primaryActionTarget || null;
  if (body.primary_action_target !== undefined) out.primary_action_target = body.primary_action_target || null;
  if (body.secondaryButtonText !== undefined) out.secondary_button_text = body.secondaryButtonText || null;
  if (body.secondary_button_text !== undefined) out.secondary_button_text = body.secondary_button_text || null;
  if (body.secondaryActionType !== undefined) out.secondary_action_type = body.secondaryActionType || null;
  if (body.secondary_action_type !== undefined) out.secondary_action_type = body.secondary_action_type || null;
  if (body.secondaryActionTarget !== undefined) out.secondary_action_target = body.secondaryActionTarget || null;
  if (body.secondary_action_target !== undefined) out.secondary_action_target = body.secondary_action_target || null;
  if (body.targetAudience != null) out.target_audience = body.targetAudience;
  if (body.target_audience != null) out.target_audience = body.target_audience;
  if (body.minRequiredVersion !== undefined) out.min_required_version = body.minRequiredVersion || null;
  if (body.min_required_version !== undefined) out.min_required_version = body.min_required_version || null;
  if (body.latestVersion !== undefined) out.latest_version = body.latestVersion || null;
  if (body.latest_version !== undefined) out.latest_version = body.latest_version || null;
  if (body.isBlocking !== undefined) out.is_blocking = !!body.isBlocking;
  if (body.is_blocking !== undefined) out.is_blocking = !!body.is_blocking;
  if (body.frequency != null) out.frequency = body.frequency;
  if (body.isActive !== undefined) out.is_active = !!body.isActive;
  if (body.is_active !== undefined) out.is_active = !!body.is_active;
  if (body.expiresAt !== undefined) out.expires_at = body.expiresAt || null;
  if (body.expires_at !== undefined) out.expires_at = body.expires_at || null;
  if (body.priority !== undefined) out.priority = Number(body.priority) || 0;
  return out;
}

function validateFields(row) {
  if (row.preset_type && !PRESET_TYPES.includes(row.preset_type)) {
    throw validation(`preset_type must be one of: ${PRESET_TYPES.join(', ')}`);
  }
  if (row.primary_action_type && !PRIMARY_ACTIONS.includes(row.primary_action_type)) {
    throw validation(`primary_action_type must be one of: ${PRIMARY_ACTIONS.join(', ')}`);
  }
  if (row.secondary_action_type && !SECONDARY_ACTIONS.includes(row.secondary_action_type)) {
    throw validation(`secondary_action_type must be one of: ${SECONDARY_ACTIONS.join(', ')}`);
  }
  if (row.target_audience && !AUDIENCES.includes(row.target_audience)) {
    throw validation(`target_audience must be one of: ${AUDIENCES.join(', ')}`);
  }
  if (row.frequency && !FREQUENCIES.includes(row.frequency)) {
    throw validation(`frequency must be one of: ${FREQUENCIES.join(', ')}`);
  }
  if (row.title !== undefined && !String(row.title || '').trim()) {
    throw validation('title is required');
  }
  if (row.body !== undefined && !String(row.body || '').trim()) {
    throw validation('body is required');
  }
  // Action targets required when action type needs them
  if (
    row.primary_action_type === 'in_app_route' ||
    row.primary_action_type === 'external_url'
  ) {
    if (row.primary_action_target !== undefined && !row.primary_action_target) {
      throw validation('primary_action_target is required for this primary_action_type');
    }
  }
  if (
    row.secondary_action_type === 'in_app_route' ||
    row.secondary_action_type === 'external_url'
  ) {
    if (row.secondary_action_target !== undefined && !row.secondary_action_target) {
      throw validation('secondary_action_target is required for this secondary_action_type');
    }
  }
}

/** Admin create */
async function create(body, adminId) {
  const row = normalizeBody(body);
  if (!row.title) throw validation('title is required');
  if (!row.body) throw validation('body is required');
  if (!row.preset_type) row.preset_type = 'custom';
  if (!row.primary_button_text) row.primary_button_text = 'OK';
  if (!row.primary_action_type) row.primary_action_type = 'dismiss_only';
  if (!row.target_audience) row.target_audience = 'all';
  if (!row.frequency) row.frequency = 'once_per_user';
  if (row.is_active === undefined) row.is_active = true;
  if (row.is_blocking === undefined) row.is_blocking = false;
  if (row.priority === undefined) row.priority = 0;
  row.created_by = adminId || null;
  row.updated_at = new Date().toISOString();

  validateFields(row);

  const { data, error } = await supabase.from('popups').insert(row).select('*').single();
  if (error) throw error;
  return mapPopup(data);
}

/** Admin update (partial) */
async function update(id, body, adminId) {
  const existing = await getById(id);
  const row = normalizeBody(body);
  if (!Object.keys(row).length) return existing;
  validateFields(row);
  row.updated_at = new Date().toISOString();

  const { data, error } = await supabase
    .from('popups')
    .update(row)
    .eq('id', id)
    .select('*')
    .single();
  if (error) throw error;
  return mapPopup(data);
}

/** Admin toggle active */
async function setActive(id, isActive) {
  const { data, error } = await supabase
    .from('popups')
    .update({ is_active: !!isActive, updated_at: new Date().toISOString() })
    .eq('id', id)
    .select('*')
    .single();
  if (error) throw error;
  if (!data) throw notFound('Pop-up not found');
  return mapPopup(data);
}

/** Admin hard delete */
async function remove(id) {
  const { data, error } = await supabase.from('popups').delete().eq('id', id).select('id').maybeSingle();
  if (error) throw error;
  if (!data) throw notFound('Pop-up not found');
  return { ok: true, id };
}

/**
 * Client (or admin) acknowledgement.
 * For terms_policy + accept_terms action, also stamps users.accepted_terms_at.
 */
async function acknowledge(popupId, userId, { action = 'dismiss', appVersion } = {}) {
  if (!userId) throw validation('Authentication required to acknowledge');
  const allowed = ['dismiss', 'primary', 'secondary', 'accept_terms'];
  if (!allowed.includes(action)) throw validation(`action must be one of: ${allowed.join(', ')}`);

  const { data: popup } = await supabase.from('popups').select('id, preset_type').eq('id', popupId).maybeSingle();
  if (!popup) throw notFound('Pop-up not found');

  // Upsert acknowledgement (unique on popup_id, user_id, action)
  const { error: ackErr } = await supabase.from('popup_acknowledgements').upsert(
    {
      popup_id: popupId,
      user_id: userId,
      action,
      app_version: appVersion || null,
      created_at: new Date().toISOString(),
    },
    { onConflict: 'popup_id,user_id,action' }
  );
  if (ackErr) throw ackErr;

  if (action === 'accept_terms' || (action === 'primary' && popup.preset_type === 'terms_policy')) {
    await supabase
      .from('users')
      .update({ accepted_terms_at: new Date().toISOString() })
      .eq('id', userId);
  }

  return { ok: true, popupId, action };
}

/**
 * One-click preset builders — return a fully-populated draft object
 * that the admin can still edit before saving.
 */
function presetDraft(presetType) {
  const drafts = {
    app_update: {
      presetType: 'app_update',
      title: 'New Update Available',
      body: 'A new version of EstatePal is available with faster search and improvements. Please update to continue.',
      primaryButtonText: 'Update Now',
      primaryActionType: 'play_store_update',
      primaryActionTarget: null,
      secondaryButtonText: 'Later',
      secondaryActionType: 'dismiss_only',
      targetAudience: 'all',
      minRequiredVersion: null,
      latestVersion: null,
      isBlocking: false,
      frequency: 'once_per_version',
      isActive: true,
      priority: 100,
    },
    in_app_navigation: {
      presetType: 'in_app_navigation',
      title: 'Complete your profile',
      body: 'Finish identity verification to build trust with buyers and unlock more features.',
      primaryButtonText: 'Go to Profile',
      primaryActionType: 'in_app_route',
      primaryActionTarget: '/me',
      secondaryButtonText: 'Maybe Later',
      secondaryActionType: 'dismiss_only',
      targetAudience: 'all',
      isBlocking: false,
      frequency: 'once_per_user',
      isActive: true,
      priority: 40,
    },
    terms_policy: {
      presetType: 'terms_policy',
      title: 'Updates to our Terms of Service',
      body: 'We have updated our Terms of Service and Privacy Policy. Please review and accept to continue using EstatePal.',
      learnMoreText: 'Learn more',
      learnMoreUrl: 'https://estatepal.app/terms',
      primaryButtonText: 'OK / I Agree',
      primaryActionType: 'dismiss_only',
      secondaryButtonText: null,
      secondaryActionType: null,
      targetAudience: 'all',
      isBlocking: true,
      frequency: 'once_per_user',
      isActive: true,
      priority: 90,
    },
    promo_campaign: {
      presetType: 'promo_campaign',
      title: 'List free this week!',
      body: 'List your land or sugarcane plantation free this week. Reach serious buyers across Uganda.',
      primaryButtonText: 'Post Now',
      primaryActionType: 'in_app_route',
      primaryActionTarget: '/sell',
      secondaryButtonText: 'Maybe Later',
      secondaryActionType: 'dismiss_only',
      targetAudience: 'all',
      isBlocking: false,
      frequency: 'once_per_user',
      isActive: true,
      priority: 30,
    },
    custom: {
      presetType: 'custom',
      title: '',
      body: '',
      primaryButtonText: 'OK',
      primaryActionType: 'dismiss_only',
      targetAudience: 'all',
      isBlocking: false,
      frequency: 'once_per_user',
      isActive: true,
      priority: 0,
    },
  };
  if (!drafts[presetType]) throw validation(`Unknown preset: ${presetType}`);
  return drafts[presetType];
}

module.exports = {
  getActive,
  listAll,
  getById,
  create,
  update,
  setActive,
  remove,
  acknowledge,
  presetDraft,
  mapPopup,
  parseSemver,
  compareSemver,
  PRESET_TYPES,
  PRIMARY_ACTIONS,
  SECONDARY_ACTIONS,
  AUDIENCES,
  FREQUENCIES,
};
