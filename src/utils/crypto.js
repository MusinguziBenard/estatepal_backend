const crypto = require('crypto');
const bcrypt = require('bcryptjs');

async function hashPassword(plain) {
  return bcrypt.hash(String(plain), 10);
}

async function comparePassword(plain, hash) {
  if (!hash) return false;
  return bcrypt.compare(String(plain), hash);
}

/** 6-digit numeric email verification code */
function generateEmailCode() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('hex');
}

/** 6-digit numeric OTP */
function generateOtp() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

/**
 * Unique listing/connection reference.
 * Format: PREFIX-YYYY-XXXXXXXX (8 hex chars) — avoids sequential collisions
 * that caused listings_reference_key unique violations under concurrent creates.
 */
function reference(prefix, _seqIgnored) {
  const year = new Date().getFullYear();
  const suffix = crypto.randomBytes(4).toString('hex').toUpperCase();
  return `${prefix}-${year}-${suffix}`;
}

/** Extra entropy helper if a rare collision still occurs */
function referenceRetry(prefix) {
  const year = new Date().getFullYear();
  const suffix = crypto.randomBytes(6).toString('hex').toUpperCase();
  return `${prefix}-${year}-${suffix}`;
}

module.exports = {
  sha256,
  randomToken,
  generateOtp,
  generateEmailCode,
  reference,
  referenceRetry,
  hashPassword,
  comparePassword,
};
