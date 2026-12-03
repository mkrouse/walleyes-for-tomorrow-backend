// Input checks shared by the form function. Nothing here touches the network.

export const FORM_TYPES = {
  contact: { subject: 'Website contact message', maxMessage: 4000 },
  volunteer: { subject: 'Volunteer interest from the website', maxMessage: 2000 }
};

export function emailAddress(value) {
  if (typeof value !== 'string') throw new Error('Enter a valid email address.');
  const email = value.trim();
  if (email.length > 254 || !/^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/.test(email)) throw new Error('Enter a valid email address.');
  return email;
}

export function line(value, label, max, required = false) {
  if (value == null || value === '') {
    if (required) throw new Error(`${label} is required.`);
    return '';
  }
  if (typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value)) throw new Error(`Check the ${label.toLowerCase()}.`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw new Error(`${label} must be under ${max} characters.`);
  if (required && !trimmed) throw new Error(`${label} is required.`);
  return trimmed;
}

export function paragraph(value, label, max, required = false) {
  if (value == null || value === '') {
    if (required) throw new Error(`${label} is required.`);
    return '';
  }
  // Allow newlines and tabs, nothing else from the control range.
  if (typeof value !== 'string' || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) throw new Error(`Check the ${label.toLowerCase()}.`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw new Error(`${label} must be under ${max} characters.`);
  if (required && !trimmed) throw new Error(`${label} is required.`);
  return trimmed;
}

// Returns a clean submission or throws with a message safe to show the visitor.
export function submission(body) {
  if (!body || typeof body !== 'object') throw new Error('Send the form fields.');
  if (body.website) throw new Error('Unable to accept this message.'); // honeypot
  const type = body.type ?? 'contact';
  const form = FORM_TYPES[type];
  if (!form) throw new Error('Unknown form.');
  return {
    type,
    name: line(body.name, 'Name', 100, true),
    email: emailAddress(body.email),
    phone: line(body.phone, 'Phone', 40),
    interests: type === 'volunteer' ? line(body.interests, 'Interests', 300) : '',
    message: paragraph(body.message, 'Message', form.maxMessage, type === 'contact')
  };
}

export function emailBody(s, sentAt = new Date()) {
  const rows = [
    ['Form', s.type === 'volunteer' ? 'Volunteer interest' : 'Contact'],
    ['Name', s.name],
    ['Email', s.email],
    ['Phone', s.phone],
    ['Interests', s.interests]
  ].filter(([, v]) => v);
  return [
    ...rows.map(([k, v]) => `${k}: ${v}`),
    '',
    s.message || '(no message)',
    '',
    `Sent from the chapter website on ${sentAt.toISOString()}. Reply to this email to answer ${s.name}.`
  ].join('\n');
}

export function sameOrigin(origin, expected) {
  try { return Boolean(origin && expected && new URL(origin).origin === new URL(expected).origin); }
  catch { return false; }
}
