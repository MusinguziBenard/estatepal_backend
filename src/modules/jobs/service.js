/**
 * Scheduled jobs — call from an external scheduler (cron-job.org) or Vercel Cron:
 *   POST /jobs/run[?task=all|feed|chats|lifecycle]
 *   Header: x-jobs-key: <JOBS_SECRET or HEALTH_KEY>
 *
 * Runs:
 *  - feed      6h automatic feed return (connection + chat stay open)
 *  - chats     7d chat expiry close + connection EXPIRED
 *  - lifecycle Day 15/20/25 lifecycle reminders + Day 30 auto-remove from feed
 *  - all       all of the above (default; same as the original single endpoint)
 *
 * Built for volume:
 *  - Every query only selects rows that actually need work, so processed rows drop
 *    out of the result set and nothing starves behind the first N rows.
 *  - Each task loops in batches until nothing is left or its time budget is used
 *    (default 20s, so a 30s scheduler timeout is never hit). Leftovers are picked up
 *    on the next run and reported as `more: true`.
 *  - Rows are claimed with a conditional update, so two overlapping runs can never
 *    send the same push twice.
 *  - One bad row is logged and skipped; it no longer aborts the whole run.
 */
const { supabase } = require('../../db/supabase');
const config = require('../../config');
const { emit, EVENTS } = require('../../events/bus');

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const BATCH = 100; // rows fetched per round
const CONCURRENCY = 10; // rows handled in parallel
const BUDGET_MS = Number(process.env.JOBS_BUDGET_MS) || 20000; // total time budget per request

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

/**
 * Repeatedly fetch a batch of rows that still need work and handle them with limited
 * concurrency, until none are left or the deadline passes.
 * `handleRow` returns truthy when it actually did something (used for counts).
 */
async function drain(fetchBatch, handleRow, deadline) {
  const seen = new Set();
  const stats = { processed: 0, done: 0, errors: 0, more: false };

  for (;;) {
    if (Date.now() >= deadline) {
      stats.more = true;
      break;
    }
    const rows = (await fetchBatch()).filter((r) => !seen.has(r.id));
    if (!rows.length) break;
    rows.forEach((r) => seen.add(r.id));

    for (let i = 0; i < rows.length; i += CONCURRENCY) {
      await Promise.all(
        rows.slice(i, i + CONCURRENCY).map(async (row) => {
          try {
            if (await handleRow(row)) stats.done += 1;
          } catch (err) {
            stats.errors += 1;
            console.error('[jobs] row failed', row.id, err?.message || err);
          }
        })
      );
      stats.processed += Math.min(CONCURRENCY, rows.length - i);
    }
  }
  return stats;
}

/**
 * 6 hours after unlock: return listing to public feed only.
 * Does NOT close the approved buyer's connection or chat.
 */
async function connectionSixHourFeedReturn(deadline = Date.now() + BUDGET_MS) {
  const cutoff = new Date(Date.now() - SIX_HOURS_MS).toISOString();

  const fetchBatch = async () => {
    const { data } = await supabase
      .from('connections')
      .select('*, listings!connections_listing_id_fkey(id, title, seller_id, status, unavailable_at, feed_locked_at, feed_locked_by_connection_id, active_connection_id)')
      .eq('status', 'UNLOCKED')
      .is('feed_lock_reminded_at', null)
      .lte('unlocked_at', cutoff)
      .order('unlocked_at', { ascending: true })
      .limit(BATCH);
    return data || [];
  };

  let returned = 0;

  const handleRow = async (c) => {
    // Claim the row; if another run already took it, skip so no duplicate push goes out.
    const { data: claimed } = await supabase
      .from('connections')
      .update({ feed_lock_reminded_at: new Date().toISOString() })
      .eq('id', c.id)
      .is('feed_lock_reminded_at', null)
      .select('id');
    if (!claimed || !claimed.length) return false;

    const listing = c.listings;
    if (
      listing &&
      !listing.unavailable_at &&
      (listing.feed_locked_by_connection_id === c.id ||
        listing.active_connection_id === c.id ||
        listing.status === 'IN_DEAL' ||
        listing.feed_locked_at)
    ) {
      // Only auto-return if not sold / unavailable
      const patch = {
        feed_locked_at: null,
        feed_locked_by_connection_id: null,
        // Keep active_connection_id so we know who is connected; clear feed lock only
        status: listing.status === 'IN_DEAL' ? 'PUBLISHED' : listing.status,
      };
      // If sold/leased statuses somehow, skip
      if (!['SOLD', 'LEASED', 'UNAVAILABLE', 'EXPIRED'].includes(listing.status)) {
        await supabase.from('listings').update(patch).eq('id', listing.id);
        returned += 1;
      }
    }

    emit(EVENTS.CONNECTION_SIX_HOUR_REMINDER, {
      connectionId: c.id,
      listingId: c.listing_id,
      sellerId: listing?.seller_id,
      requesterId: c.requester_id,
      title: listing?.title,
      feedReturned: true,
    });
    return true;
  };

  const stats = await drain(fetchBatch, handleRow, deadline);
  return { returned, processed: stats.done, errors: stats.errors, more: stats.more };
}

/** Close chats whose expires_at has passed; mark connection EXPIRED; clear deal lock if still held */
async function expireChats(deadline = Date.now() + BUDGET_MS) {
  const fetchBatch = async () => {
    const { data } = await supabase
      .from('chat_threads')
      .select('id, listing_id, buyer_id, seller_id, connection_id')
      .is('closed_at', null)
      .lt('expires_at', new Date().toISOString())
      .order('expires_at', { ascending: true })
      .limit(BATCH);
    return data || [];
  };

  const handleRow = async (t) => {
    const now = new Date().toISOString();

    // Claim the thread; if another run already closed it, skip (no duplicate push).
    const { data: claimed } = await supabase
      .from('chat_threads')
      .update({ closed_at: now, closed_reason: 'CHAT_WINDOW_EXPIRED' })
      .eq('id', t.id)
      .is('closed_at', null)
      .select('id');
    if (!claimed || !claimed.length) return false;

    await supabase
      .from('connections')
      .update({ status: 'EXPIRED' })
      .eq('id', t.connection_id)
      .eq('status', 'UNLOCKED');

    // If this connection still held the feed lock, clear it so listing can stay/return public
    if (t.listing_id && t.connection_id) {
      const { data: listing } = await supabase
        .from('listings')
        .select('id, status, unavailable_at, feed_locked_by_connection_id, active_connection_id')
        .eq('id', t.listing_id)
        .maybeSingle();
      if (
        listing &&
        !listing.unavailable_at &&
        (listing.feed_locked_by_connection_id === t.connection_id ||
          listing.active_connection_id === t.connection_id)
      ) {
        await supabase
          .from('listings')
          .update({
            feed_locked_at: null,
            feed_locked_by_connection_id: null,
            active_connection_id: null,
            status: listing.status === 'IN_DEAL' ? 'PUBLISHED' : listing.status,
          })
          .eq('id', listing.id);
      }
    }

    emit(EVENTS.CHAT_THREAD_CLOSED, {
      threadId: t.id,
      listingId: t.listing_id,
      buyerId: t.buyer_id,
      sellerId: t.seller_id,
      connectionId: t.connection_id,
      reason: 'CHAT_WINDOW_EXPIRED',
    });
    return true;
  };

  const stats = await drain(fetchBatch, handleRow, deadline);
  return { closed: stats.done, errors: stats.errors, more: stats.more };
}

/**
 * PostgREST filter for "listing age start is in (lower, upper]", where
 * start = renewed_at, or published_at when never renewed (same rule as before).
 */
function startBetween(upperIso, lowerIso) {
  const lowR = lowerIso ? `,renewed_at.gt.${lowerIso}` : '';
  const lowP = lowerIso ? `,published_at.gt.${lowerIso}` : '';
  return `and(renewed_at.lte.${upperIso}${lowR}),and(renewed_at.is.null,published_at.lte.${upperIso}${lowP})`;
}

/**
 * Day 15/20/25 reminders + day-30 expiry.
 * Same rules as before (a listing gets only the latest reminder it has reached; a
 * day-25 listing no longer receives a late "day 20" after its day-25 reminder).
 * Each stage queries only the rows it needs, so any number of listings is covered.
 */
async function lifecycleReminders(deadline = Date.now() + BUDGET_MS) {
  const expiryDays = config.listingExpiryDays || 30;
  const iso = (days) => new Date(Date.now() - days * DAY_MS).toISOString();
  const summary = { d15: 0, d20: 0, d25: 0, expired: 0, errors: 0, more: false };

  const baseQuery = () =>
    supabase
      .from('listings')
      .select('id, seller_id, title, published_at, renewed_at')
      .eq('status', 'PUBLISHED')
      .is('unavailable_at', null)
      .is('feed_locked_at', null);

  // ── Day 30: expire ──
  {
    const upper = iso(expiryDays);
    const fetchBatch = async () => {
      const { data } = await baseQuery().or(startBetween(upper)).order('published_at', { ascending: true }).limit(BATCH);
      return data || [];
    };
    const handleRow = async (row) => {
      const { data: claimed } = await supabase
        .from('listings')
        .update({
          status: 'EXPIRED',
          unavailable_at: new Date().toISOString(),
          unavailable_reason: 'EXPIRED',
        })
        .eq('id', row.id)
        .eq('status', 'PUBLISHED')
        .select('id');
      if (!claimed || !claimed.length) return false;
      emit(EVENTS.LISTING_EXPIRED, { listingId: row.id, sellerId: row.seller_id, title: row.title });
      return true;
    };
    const s = await drain(fetchBatch, handleRow, deadline);
    summary.expired = s.done;
    summary.errors += s.errors;
    summary.more = summary.more || s.more;
  }

  // ── Day 25 / 20 / 15 reminders ──
  const stages = [
    { day: 25, key: 'd25', col: 'lifecycle_reminder_25_sent_at', upper: iso(25), lower: iso(expiryDays) },
    { day: 20, key: 'd20', col: 'lifecycle_reminder_20_sent_at', upper: iso(20), lower: iso(25) },
    { day: 15, key: 'd15', col: 'lifecycle_reminder_15_sent_at', upper: iso(15), lower: iso(20) },
  ];

  for (const st of stages) {
    const fetchBatch = async () => {
      const { data } = await baseQuery()
        .is(st.col, null)
        .or(startBetween(st.upper, st.lower))
        .order('published_at', { ascending: true })
        .limit(BATCH);
      return data || [];
    };
    const handleRow = async (row) => {
      // Claim: only the run that flips the column from NULL sends the push.
      const { data: claimed } = await supabase
        .from('listings')
        .update({ [st.col]: new Date().toISOString() })
        .eq('id', row.id)
        .is(st.col, null)
        .select('id');
      if (!claimed || !claimed.length) return false;
      emit(EVENTS.LISTING_LIFECYCLE_REMINDER, {
        listingId: row.id,
        sellerId: row.seller_id,
        title: row.title,
        day: st.day,
      });
      return true;
    };
    const s = await drain(fetchBatch, handleRow, deadline);
    summary[st.key] = s.done;
    summary.errors += s.errors;
    summary.more = summary.more || s.more;
  }

  return summary;
}

const TASK_NAMES = ['all', 'feed', 'chats', 'lifecycle'];

/**
 * @param {'all'|'feed'|'chats'|'lifecycle'} task  defaults to 'all' (original behaviour)
 */
async function runAll(task = 'all') {
  if (!TASK_NAMES.includes(task)) task = 'all';
  const start = Date.now();
  const total = BUDGET_MS;
  // In 'all' mode each task gets a third of the budget so one backlog can't starve the others.
  const slot = (i) => (task === 'all' ? start + Math.floor((total / 3) * (i + 1)) : start + total);

  const summary = {};
  if (task === 'all' || task === 'feed') summary.sixHour = await connectionSixHourFeedReturn(slot(0));
  if (task === 'all' || task === 'chats') summary.chats = await expireChats(slot(1));
  if (task === 'all' || task === 'lifecycle') summary.life = await lifecycleReminders(slot(2));

  // Always log 'all' and the daily lifecycle run (proof the scheduler is alive);
  // log the frequent tasks only when they did something, to keep job_runs small.
  const parts = Object.values(summary);
  const worked = parts.some((p) => Object.entries(p).some(([k, v]) => typeof v === 'number' && k !== 'errors' && v > 0));
  const trouble = parts.some((p) => p.errors > 0 || p.more);
  if (task === 'all' || task === 'lifecycle' || worked || trouble) {
    await logJob(task === 'all' ? 'runAll' : `run:${task}`, { ...summary, ms: Date.now() - start }, !parts.some((p) => p.errors > 0));
  }
  return summary;
}

module.exports = {
  runAll,
  connectionSixHourReminders: connectionSixHourFeedReturn,
  connectionSixHourFeedReturn,
  expireChats,
  lifecycleReminders,
};
