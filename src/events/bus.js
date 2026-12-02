/**
 * Lightweight in-process event bus (signals).
 * Modules emit domain events; listeners handle push, realtime broadcasts, side-effects.
 *
 * Serverless-safe: every listener runs through runInBackground(), so (a) a failing
 * listener can never crash the request or leave an unhandled rejection, and (b) on
 * Vercel the invocation is kept alive (waitUntil) until the listener has finished.
 */
const { EventEmitter } = require('events');
const { runInBackground } = require('../utils/background');

const bus = new EventEmitter();
bus.setMaxListeners(80);

const EVENTS = {
  // Auth
  USER_SIGNED_UP: 'user.signed_up',
  USER_SIGNED_IN: 'user.signed_in',
  EMAIL_VERIFIED: 'user.email_verified',
  PHONE_VERIFIED: 'user.phone_verified',
  IDENTITY_SUBMITTED: 'user.identity_submitted',
  IDENTITY_VERIFIED: 'user.identity_verified',
  IDENTITY_REJECTED: 'user.identity_rejected',

  // Listings
  LISTING_CREATED: 'listing.created',
  LISTING_PROOF_SUBMITTED: 'listing.proof_submitted',
  LISTING_UNDER_REVIEW: 'listing.under_review',
  LISTING_APPROVED: 'listing.approved',
  LISTING_REJECTED: 'listing.rejected',
  LISTING_UPDATED: 'listing.updated',
  LISTING_LIKED: 'listing.liked',
  LISTING_VIEWED: 'listing.viewed',
  LISTING_INTERESTED: 'listing.interested',
  LISTING_MARKED_UNAVAILABLE: 'listing.marked_unavailable',
  LISTING_REMINDER: 'listing.reminder',

  // Connections
  CONNECTION_REQUESTED: 'connection.requested',
  CONNECTION_PROOF_SUBMITTED: 'connection.proof_submitted',
  CONNECTION_UNLOCKED: 'connection.unlocked',
  CONNECTION_REJECTED: 'connection.rejected',

  // Chat
  CHAT_MESSAGE: 'chat.message',
  CHAT_THREAD_CLOSED: 'chat.thread_closed',

  // Payments
  PAYMENT_PROOF_SUBMITTED: 'payment.proof_submitted',
  PAYMENT_VERIFIED: 'payment.verified',
  PAYMENT_REJECTED: 'payment.rejected',

  // Admin
  ADMIN_ACTION: 'admin.action',
};

function emit(event, payload = {}) {
  const envelope = { event, at: new Date().toISOString(), ...payload };
  bus.emit(event, envelope);
  bus.emit('*', envelope); // wildcard for logging / metrics
  return envelope;
}

/** Register a listener. The handler may be async; it is tracked and error-isolated. */
function on(event, handler) {
  const wrapped = (envelope) => {
    runInBackground(event, () => handler(envelope));
  };
  bus.on(event, wrapped);
  return () => bus.off(event, wrapped);
}

function once(event, handler) {
  bus.once(event, (envelope) => {
    runInBackground(event, () => handler(envelope));
  });
}

module.exports = { bus, EVENTS, emit, on, once };
