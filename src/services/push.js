/**
 * Expo Push Notifications.
 * Sends to Expo push tokens stored on users/devices.
 * Failures are logged, never thrown — push is best-effort.
 * Optional imageURL attaches a rich banner (iOS mutable content / Android big picture via Expo).
 */

const EXPO_URL = 'https://exp.host/--/api/v2/push/send';

/** Resize Cloudinary URLs for fast mobile push banners; pass through other hosts. */
function bannerImageUrl(url) {
  if (!url || typeof url !== 'string') return undefined;
  const u = url.trim();
  if (!/^https?:\/\//i.test(u)) return undefined;
  if (u.includes('res.cloudinary.com') && u.includes('/upload/')) {
    // Insert transformation after /upload/
    return u.replace('/upload/', '/upload/w_1024,h_512,c_fill,q_auto,f_jpg/');
  }
  return u;
}

async function sendExpo(messages) {
  if (!messages.length) return;
  const chunks = [];
  for (let i = 0; i < messages.length; i += 100) {
    chunks.push(messages.slice(i, i + 100));
  }
  for (const chunk of chunks) {
    try {
      const res = await fetch(EXPO_URL, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Accept-Encoding': 'gzip, deflate',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(chunk),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) console.warn('[push] Expo error', res.status, body);
    } catch (e) {
      console.warn('[push] network error', e.message);
    }
  }
}

function toMessages(tokens, { title, body, data, imageUrl }) {
  const unique = [...new Set((tokens || []).filter(Boolean))];
  const image = bannerImageUrl(imageUrl);
  return unique.map((to) => {
    const msg = {
      to,
      sound: 'default',
      title,
      body,
      data: data || {},
      priority: 'high',
      channelId: 'default',
    };
    if (image) {
      // Expo rich notification (Android big picture). iOS needs a notification service
      // extension for attachments; imageUrl in data still helps the app on open.
      msg.mutableContent = true;
      msg.richContent = { image };
      msg.image = image;
      msg.data = { ...(msg.data || {}), imageUrl: image };
    }
    return msg;
  });
}

/**
 * @param {string[]} tokens
 * @param {{ title: string, body: string, data?: object, imageUrl?: string }} payload
 */
async function notify(tokens, payload) {
  const messages = toMessages(tokens, payload);
  if (!messages.length) return;
  await sendExpo(messages);
}

module.exports = { notify, sendExpo, bannerImageUrl };
