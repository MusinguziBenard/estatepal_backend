/**
 * Scheduled jobs — call from Vercel Cron or external scheduler:
 *   POST /jobs/run  Header: x-jobs-key: <JOBS_SECRET or HEALTH_KEY>
 *
 * Runs:
 *  - 6h connection check-in reminders (owner + buyer)
 *  - 7d chat expiry close
 *  - Day 15/20/25 lifecycle reminders
 *  - Day 30 auto-remove from feed
 */
const { supabase } = require('../../db/supabase');
const config = require('../../config');
const { emit, EVENTS } = require('../../events/bus');
const { mapListing } = require('../../utils/mappers');

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

async function logJob(name, summary, ok = true) {
  try {
    await supabase.from('job_runs').insert({
      job_name: name,
      finished_at: new Date().toISOString(),
      ok,
      summary,
    });
  } catch {
    /* ignore */
  }
}

/** 6 hours after unlock: remind owner + buyer if still UNLOCKED and feed locked */
async function connectionSixHourReminders() {
  const cutoff = new Date(Date.now() - SIX_HOURS_MS).toISOString();
  const { data: conns } = await supabase
    .from('connections')
    .select('*, listings!connections_listing_id_fkey(id, title, seller_id)')
    .eq('status', 'UNLOCKED')
    .is('feed_lock_reminded_at', null)
    .lte('unlocked_at', cutoff)
    .limit(100);

  let sent = 0;
  for (const c of conns || []) {
    await supabase
      .from('connections')
      .update({ feed_lock_reminded_at: new Date().toISOString() })
      .eq('id', c.id);

    emit(EVENTS.CONNECTION_SIX_HOUR_REMINDER, {
      connectionId: c.id,
      listingId: c.listing_id,
      sellerId: c.listings?.seller_id,
      requesterId: c.requester_id,
      title: c.listings?.title,
    });
    sent += 1;
  }
  return { sent };
}

/** Close chats whose chat_expires_at has passed (and connection not sold) */
async function expireChats() {
  const now = new Date().toISOString();
  const { data: threads } = await supabase
    .from('chat_threads')
    .select('id, listing_id, buyer_id, seller_id, connection_id')
    .is('closed_at', null)
    .lt('expires_at', now)
    .limit(100);

  let closed = 0;
  for (const t of threads || []) {
    await supabase
      .from('chat_threads')
      .update({ closed_at: now, closed_reason: 'CHAT_WINDOW_EXPIRED' })
      .eq('id', t.id);

    await supabase
      .from('connections')
      .update({ status: 'EXPIRED' })
      .eq('id', t.connection_id)
      .eq('status', 'UNLOCKED');

    emit(EVENTS.CHAT_THREAD_CLOSED, {
      threadId: t.id,
      listingId: t.listing_id,
      buyerId: t.buyer_id,
      sellerId: t.seller_id,
      reason: 'CHAT_WINDOW_EXPIRED',
    });
    closed += 1;
  }
  return { closed };
}

function daysSince(iso) {
  if (!iso) return 0;
  return (Date.now() - new Date(iso).getTime()) / (24 * 60 * 60 * 1000);
}

async function lifecycleReminders() {
  const { data: listings } = await supabase
    .from('listings')
    .select('*')
    .eq('status', 'PUBLISHED')
    .is('unavailable_at', null)
    .is('feed_locked_at', null)
    .limit(200);

  const summary = { d15: 0, d20: 0, d25: 0, expired: 0 };

  for (const row of listings || []) {
    const start = row.renewed_at || row.published_at;
    const d = daysSince(start);
    const expiryDays = config.listingExpiryDays || 30;

    if (d >= expiryDays) {
      await supabase
        .from('listings')
        .update({
          status: 'EXPIRED',
          unavailable_at: new Date().toISOString(),
          unavailable_reason: 'EXPIRED',
        })
        .eq('id', row.id);

      emit(EVENTS.LISTING_EXPIRED, {
        listingId: row.id,
        sellerId: row.seller_id,
        title: row.title,
      });
      summary.expired += 1;
      continue;
    }

    if (d >= 25 && !row.lifecycle_reminder_25_sent_at) {
      await supabase
        .from('listings')
        .update({ lifecycle_reminder_25_sent_at: new Date().toISOString() })
        .eq('id', row.id);
      emit(EVENTS.LISTING_LIFECYCLE_REMINDER, {
        listingId: row.id,
        sellerId: row.seller_id,
        title: row.title,
        day: 25,
      });
      summary.d25 += 1;
    } else if (d >= 20 && !row.lifecycle_reminder_20_sent_at) {
      await supabase
        .from('listings')
        .update({ lifecycle_reminder_20_sent_at: new Date().toISOString() })
        .eq('id', row.id);
      emit(EVENTS.LISTING_LIFECYCLE_REMINDER, {
        listingId: row.id,
        sellerId: row.seller_id,
        title: row.title,
        day: 20,
      });
      summary.d20 += 1;
    } else if (d >= 15 && !row.lifecycle_reminder_15_sent_at) {
      await supabase
        .from('listings')
        .update({ lifecycle_reminder_15_sent_at: new Date().toISOString() })
        .eq('id', row.id);
      emit(EVENTS.LISTING_LIFECYCLE_REMINDER, {
        listingId: row.id,
        sellerId: row.seller_id,
        title: row.title,
        day: 15,
      });
      summary.d15 += 1;
    }
  }

  return summary;
}

async function runAll() {
  const sixHour = await connectionSixHourReminders();
  const chats = await expireChats();
  const life = await lifecycleReminders();
  const summary = { sixHour, chats, life, at: new Date().toISOString() };
  await logJob('marketplace_tick', summary, true);
  return summary;
}

module.exports = { runAll, connectionSixHourReminders, expireChats, lifecycleReminders };
