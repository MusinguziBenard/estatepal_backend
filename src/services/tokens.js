const { supabase } = require('../db/supabase');

const PAGE = 1000; // Supabase/PostgREST default max rows per request
const IN_CHUNK = 100; // keep `.in(...)` lists well under URL length limits

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/** Collect Expo push tokens for these user ids from `devices` (chunked + paged). */
async function deviceTokensForUserIds(ids) {
  const tokens = [];
  for (const part of chunk(ids, IN_CHUNK)) {
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await supabase
        .from('devices')
        .select('push_token')
        .in('user_id', part)
        .order('id', { ascending: true })
        .range(from, from + PAGE - 1);
      if (error) break;
      for (const d of data || []) tokens.push(d.push_token);
      if (!data || data.length < PAGE) break;
    }
  }
  return tokens;
}

/**
 * Collect Expo push tokens for given user ids.
 */
async function tokensForUsers(userIds) {
  if (!userIds?.length) return [];
  // Respect each user's notification toggle (Play policy: user-controllable notifications).
  const enabledUsers = [];
  for (const part of chunk([...new Set(userIds)], IN_CHUNK)) {
    // null is treated as opted-in (matches mapUser: notifications_enabled !== false)
    const { data } = await supabase
      .from('users')
      .select('id, push_tokens, notifications_enabled')
      .in('id', part);
    for (const u of data || []) {
      if (u.notifications_enabled !== false) enabledUsers.push(u);
    }
  }
  const ids = enabledUsers.map((u) => u.id);
  if (!ids.length) return [];

  const fromDevices = await deviceTokensForUserIds(ids);
  const fromUsers = enabledUsers.flatMap((u) => u.push_tokens || []);

  return [...new Set([...fromDevices, ...fromUsers].filter(Boolean))];
}

/**
 * All registered tokens for users who haven't opted out (for broadcasts e.g. new published listing).
 * Pages through every row, so it keeps working past Supabase's 1000-row default cap.
 */
async function allTokens() {
  // Fast path: one joined query, paged. devices.user_id → users.id is a real FK.
  const joined = [];
  let joinFailed = false;
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from('devices')
      .select('push_token, users!inner(notifications_enabled)')
      .eq('users.notifications_enabled', true)
      .order('id', { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) {
      joinFailed = true;
      break;
    }
    for (const d of data || []) joined.push(d.push_token);
    if (!data || data.length < PAGE) break;
  }
  if (!joinFailed) return [...new Set(joined.filter(Boolean))];

  // Fallback (original logic, but paged + chunked): users first, then their devices.
  const userIds = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from('users')
      .select('id')
      .eq('notifications_enabled', true)
      .order('id', { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) break;
    for (const u of data || []) userIds.push(u.id);
    if (!data || data.length < PAGE) break;
  }
  if (!userIds.length) return [];
  const tokens = await deviceTokensForUserIds(userIds);
  return [...new Set(tokens.filter(Boolean))];
}

/** Admin user ids */
async function adminUserIds() {
  const { data } = await supabase.from('users').select('id').eq('role', 'admin');
  return (data || []).map((u) => u.id);
}

module.exports = { tokensForUsers, allTokens, adminUserIds };
