import { test } from 'node:test';
import assert from 'node:assert/strict';
import { submission, emailBody, sameOrigin } from '../src/validation.js';

const base = { name: 'Pat Angler', email: 'pat@example.org', message: 'Hello chapter' };

test('accepts a valid contact submission and trims fields', () => {
  const s = submission({ ...base, name: '  Pat Angler ' });
  assert.equal(s.type, 'contact');
  assert.equal(s.name, 'Pat Angler');
  assert.equal(s.interests, '');
});

test('contact needs a message; volunteer does not', () => {
  assert.throws(() => submission({ ...base, message: '' }), /Message is required/);
  assert.equal(submission({ ...base, type: 'volunteer', message: '', interests: 'Habitat workdays' }).interests, 'Habitat workdays');
});

test('rejects bad email, unknown types, honeypot and header injection', () => {
  assert.throws(() => submission({ ...base, email: 'nope' }), /valid email/);
  assert.throws(() => submission({ ...base, email: 'a@b.com\nBcc: x@y.com' }), /valid email/);
  assert.throws(() => submission({ ...base, type: 'newsletter' }), /Unknown form/);
  assert.throws(() => submission({ ...base, website: 'http://spam' }), /Unable/);
  assert.throws(() => submission({ ...base, name: 'Pat\r\nBcc: x' }), /name/);
});

test('message keeps newlines but enforces length', () => {
  assert.equal(submission({ ...base, message: 'one\ntwo' }).message, 'one\ntwo');
  assert.throws(() => submission({ ...base, message: 'x'.repeat(4001) }), /under 4000/);
});

test('email body lists filled fields only', () => {
  const body = emailBody(submission({ ...base, phone: '920-555-0100' }), new Date('2027-01-01T00:00:00Z'));
  assert.match(body, /Phone: 920-555-0100/);
  assert.doesNotMatch(body, /Interests:/);
  assert.match(body, /2027-01-01T00:00:00.000Z/);
});

test('sameOrigin compares full origins', () => {
  assert.equal(sameOrigin('https://site.example', 'https://site.example/'), true);
  assert.equal(sameOrigin('https://evil.example', 'https://site.example'), false);
  assert.equal(sameOrigin(null, 'https://site.example'), false);
});
