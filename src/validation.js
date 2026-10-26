import { createHash } from 'node:crypto';
export function emailAddress(value) {
  if (typeof value !== 'string') throw new Error('Enter a valid email address.');
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Enter a valid email address.');
  return email;
}
export function text(value, max = 100) {
  if (value == null) return '';
  if (typeof value !== 'string' || value.length > max || /[\x00-\x1f\x7f]/.test(value)) throw new Error('Check the entered text.');
  return value.trim();
}
export function subscriber(body) {
  if (body.consent !== true) throw new Error('Please agree to the newsletter interest notice.');
  if (body.website) throw new Error('Unable to accept this request.');
  const email = emailAddress(body.email);
  return { id: createHash('sha256').update(email).digest('hex'), kind: 'newsletter', email,
    firstName: text(body.firstName, 60), status: 'pending_activation',
    consent: { version: 'newsletter-interest-v1', acceptedAt: new Date().toISOString() },
    source: 'website', createdAt: new Date().toISOString(), ttl: -1 };
}
export function member(body) {
  const statuses = ['interested', 'active', 'lapsed'];
  if (!statuses.includes(body.status)) throw new Error('Choose a valid membership status.');
  const firstName = text(body.firstName, 60), lastName = text(body.lastName, 60);
  if (!firstName || !lastName) throw new Error('First and last name are required.');
  return { kind: 'member', email: emailAddress(body.email), firstName, lastName,
    city: text(body.city, 100), status: body.status, updatedAt: new Date().toISOString(), ttl: -1 };
}
export function isAdmin(encoded) {
  try { const p = JSON.parse(Buffer.from(encoded || '', 'base64').toString());
    return Boolean(p.userId && Array.isArray(p.userRoles) && p.userRoles.includes('chapter-admin'));
  } catch { return false; }
}
export function sameOrigin(origin, expected) {
  try { return Boolean(origin && expected && new URL(origin).origin === new URL(expected).origin); }
  catch { return false; }
}
