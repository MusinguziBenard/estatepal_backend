/**
 * Upload photos straight to Cloudinary (Expo / React Native), then send only the returned
 * https URL to the API. Needed because Vercel rejects request bodies larger than 4.5 MB,
 * and phone photos sent as base64 exceed that quickly.
 *
 *   npx expo install expo-image-manipulator
 *
 * Usage:
 *   const urls = await uploadImages({ apiUrl, token, uris, purpose: 'listing' });
 *   await api.post('/listings', { ...form, images: urls });          // https URLs are accepted
 *
 *   const idUrl = await uploadImage({ apiUrl, token, uri, purpose: 'verification' });
 *   await api.post('/verification', { nationalIdImage: idUrl, nationalIdName });  // same endpoint as before
 *
 * purpose: 'listing' | 'profile' | 'verification'
 */
import * as ImageManipulator from 'expo-image-manipulator';

const MAX_WIDTH = 1600; // plenty for phone screens, keeps files ~200–500 KB
const QUALITY = 0.75;

async function shrink(uri) {
  // First pass reads the real size so small images are never upscaled.
  const probe = await ImageManipulator.manipulateAsync(uri, [], { format: ImageManipulator.SaveFormat.JPEG });
  const actions = probe.width > MAX_WIDTH ? [{ resize: { width: MAX_WIDTH } }] : [];
  return ImageManipulator.manipulateAsync(uri, actions, {
    compress: QUALITY,
    format: ImageManipulator.SaveFormat.JPEG,
  });
}

export async function uploadImage({ apiUrl, token, uri, purpose = 'listing' }) {
  const photo = await shrink(uri);

  const signRes = await fetch(`${apiUrl}/uploads/sign`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ purpose }),
  });
  const sign = await signRes.json().catch(() => ({}));
  if (!signRes.ok) throw new Error(sign.message || 'Could not start upload');

  const form = new FormData();
  form.append('file', { uri: photo.uri, type: 'image/jpeg', name: 'photo.jpg' });
  form.append('api_key', sign.apiKey);
  form.append('timestamp', String(sign.timestamp));
  form.append('signature', sign.signature);
  form.append('folder', sign.folder);

  const upRes = await fetch(sign.uploadUrl, { method: 'POST', body: form });
  const up = await upRes.json().catch(() => ({}));
  if (!upRes.ok || !up.secure_url) throw new Error(up?.error?.message || 'Upload failed');
  return up.secure_url;
}

/** Uploads in parallel (max 3 at a time keeps weak mobile networks happy). */
export async function uploadImages({ apiUrl, token, uris, purpose = 'listing' }) {
  const out = [];
  for (let i = 0; i < uris.length; i += 3) {
    const batch = uris.slice(i, i + 3);
    out.push(...(await Promise.all(batch.map((uri) => uploadImage({ apiUrl, token, uri, purpose })))));
  }
  return out;
}
