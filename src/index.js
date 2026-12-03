import { app } from '@azure/functions';
import { contactHandler, configHandler } from './contact.js';
import { authHandler, callbackHandler } from './oauth.js';

// Contact + volunteer form -> email to the chapter inbox.
app.http('contact', { route: 'contact', methods: ['POST'], authLevel: 'anonymous', handler: contactHandler() });
app.http('contact-config', { route: 'contact-config', methods: ['GET'], authLevel: 'anonymous', handler: configHandler() });

// Decap CMS GitHub sign-in.
app.http('auth', { route: 'auth', methods: ['GET'], authLevel: 'anonymous', handler: authHandler() });
app.http('callback', { route: 'callback', methods: ['GET'], authLevel: 'anonymous', handler: callbackHandler() });
