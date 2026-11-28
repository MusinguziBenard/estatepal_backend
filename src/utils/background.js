/**
 * Background work that must survive after the HTTP response is sent.
 *
 * On Vercel a function can be frozen the moment it responds, which would silently
 * drop push notifications, realtime broadcasts and audit side-effects that were
 * started but not finished. Vercel exposes `waitUntil` for exactly this: it keeps
 * the invocation alive until the given promise settles (no extra dependency needed;
 * this reads the same request-context hook that `@vercel/functions` uses).
 *
 * Locally / on any long-running host there is no such context, and the promise
 * simply runs to completion in the normal way.
 */
const REQ_CONTEXT = Symbol.for('@vercel/request-context');

function waitUntil(promise) {
  try {
    const ctx = globalThis[REQ_CONTEXT]?.get?.();
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(promise);
  } catch {
    /* never let bookkeeping break a request */
  }
  return promise;
}

/** Run an async task in the background; errors are logged, never thrown. */
function runInBackground(label, fn) {
  const p = Promise.resolve()
    .then(fn)
    .catch((err) => console.error(`[bg:${label}]`, err?.message || err));
  return waitUntil(p);
}

module.exports = { waitUntil, runInBackground };
