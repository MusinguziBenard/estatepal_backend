/**
 * Drop-in replacement for the old Socket.IO client (Expo / React Native).
 *
 *   npm i @supabase/supabase-js react-native-url-polyfill
 *   (and `import 'react-native-url-polyfill/auto'` once, at the very top of your app entry)
 *
 * BEFORE (Socket.IO):
 *   const socket = io(API_URL, { auth: { token } });
 *   socket.on('listing:published', onPublished);
 *   socket.on('connection:unlocked', onUnlocked);
 *
 * AFTER:
 *   const rt = await connectRealtime({ apiUrl: API_URL, token });
 *   const off = rt.on('listing:published', onPublished);   // same event names, same payloads
 *   rt.on('connection:unlocked', onUnlocked);
 *   rt.onReconnect(() => queryClient.invalidateQueries());  // refetch after a dropped connection
 *   ...
 *   rt.disconnect();                                        // on logout
 *
 * Payloads are small "something changed" signals — react by invalidating / refetching the
 * relevant React Query keys; don't render private data straight from the payload.
 */
import { createClient } from '@supabase/supabase-js';

export async function connectRealtime({ apiUrl, token }) {
  const res = await fetch(`${apiUrl}/realtime/config`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`realtime config failed (${res.status})`);
  const cfg = await res.json();

  const supabase = createClient(cfg.url, cfg.anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    realtime: { params: { eventsPerSecond: 10 } },
  });

  const handlers = new Map(); // event -> Set<fn>
  const reconnectHandlers = new Set();
  const listingChannels = new Map(); // listingId -> channel
  let everSubscribed = false;

  const dispatch = (event, payload) => handlers.get(event)?.forEach((fn) => fn(payload));

  function listen(name, events) {
    const ch = supabase.channel(name, { config: { broadcast: { self: false } } });
    events.forEach((ev) => ch.on('broadcast', { event: ev }, ({ payload }) => dispatch(ev, payload)));
    ch.subscribe((status) => {
      if (status === 'SUBSCRIBED') {
        // Broadcast is fire-and-forget: anything missed while offline must be refetched.
        if (everSubscribed) reconnectHandlers.forEach((fn) => fn());
        everSubscribed = true;
      }
    });
    return ch;
  }

  const main = [listen(cfg.channels.public, cfg.events.public), listen(cfg.channels.user, cfg.events.user)];
  if (cfg.channels.admin) main.push(listen(cfg.channels.admin, cfg.events.admin));

  return {
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event).add(fn);
      return () => handlers.get(event)?.delete(fn);
    },
    off(event, fn) {
      handlers.get(event)?.delete(fn);
    },
    onReconnect(fn) {
      reconnectHandlers.add(fn);
      return () => reconnectHandlers.delete(fn);
    },
    /** Old `subscribe:listing` — live updates for one listing screen. */
    subscribeListing(listingId) {
      if (listingChannels.has(listingId)) return;
      listingChannels.set(listingId, listen(`${cfg.listingChannelPrefix}${listingId}`, ['listing:updated']));
    },
    /** Old `unsubscribe:listing`. */
    unsubscribeListing(listingId) {
      const ch = listingChannels.get(listingId);
      if (ch) supabase.removeChannel(ch);
      listingChannels.delete(listingId);
    },
    disconnect() {
      [...main, ...listingChannels.values()].forEach((ch) => supabase.removeChannel(ch));
      listingChannels.clear();
      handlers.clear();
      reconnectHandlers.clear();
    },
  };
}
