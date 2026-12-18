const { EventEmitter } = require('events');
const { runInBackground } = require('../utils/background');

const bus = new EventEmitter();
bus.setMaxListeners(100);

const EVENTS = {
  USER_SIGNED_UP: 'user.signed_up',
  USER_SIGNED_IN: 'user.signed_in',
  EMAIL_VERIFIED: 'user.email_verified',
  PHONE_VERIFIED: 'user.phone_verified',
  IDENTITY_SUBMITTED: 'user.identity_submitted',
  IDENTITY_VERIFIED: 'user.identity_verified',
  IDENTITY_REJECTED: 'user.identity_rejected',
  PHONE_CHANGE_REQUESTED: 'user.phone_change_requested',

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
  LISTING_STILL_AVAILABLE: 'listing.still_available',
  LISTING_LIFECYCLE_REMINDER: 'listing.lifecycle_reminder',
  LISTING_EXPIRED: 'listing.expired',

  CONNECTION_REQUESTED: 'connection.requested',
  CONNECTION_PROOF_SUBMITTED: 'connection.proof_submitted',
  CONNECTION_UNLOCKED: 'connection.unlocked',
  CONNECTION_REJECTED: 'connection.rejected',
  CONNECTION_FAILED: 'connection.failed',
  CONNECTION_SIX_HOUR_REMINDER: 'connection.six_hour_reminder',

  CHAT_MESSAGE: 'chat.message',
  CHAT_THREAD_CLOSED: 'chat.thread_closed',

  PAYMENT_PROOF_SUBMITTED: 'payment.proof_submitted',
  PAYMENT_VERIFIED: 'payment.verified',
  PAYMENT_REJECTED: 'payment.rejected',

  ADMIN_ACTION: 'admin.action',
  ADMIN_BROADCAST: 'admin.broadcast',
};

function emit(event, payload = {}) {
  const envelope = { event, at: new Date().toISOString(), ...payload };
  bus.emit(event, envelope);
  bus.emit('*', envelope);
  return envelope;
}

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
