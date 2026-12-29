import { app } from '@azure/functions';
import { contactHandler, configHandler } from './contact.js';
import { authHandler, callbackHandler } from './oauth.js';

// Contact + volunteer form -> email to the chapter inbox.
app.http('contact', { route: 'contact', methods: ['POST'], authLevel: 'anonymous', handler: contactHandler() });
app.http('contact-config', { route: 'contact-config', methods: ['GET'], authLevel: 'anonymous', handler: configHandler() });

// Decap CMS GitHub sign-in.
app.http('auth', { route: 'auth', methods: ['GET'], authLevel: 'anonymous', handler: authHandler() });
app.http('callback', { route: 'callback', methods: ['GET'], authLevel: 'anonymous', handler: callbackHandler() });

// Banquet tickets: order page -> Square checkout -> webhook -> numbered roster.
import { availabilityHandler, checkoutHandler, webhookHandler, orderStatusHandler, rosterHandler, manualOrderHandler, receiptHandler, cancelOrderHandler } from './tickets/handlers.js';
app.http('tickets-availability', { route: 'tickets/availability', methods: ['GET'], authLevel: 'anonymous', handler: availabilityHandler() });
app.http('tickets-checkout', { route: 'tickets/checkout', methods: ['POST'], authLevel: 'anonymous', handler: checkoutHandler() });
app.http('tickets-order', { route: 'tickets/order', methods: ['GET'], authLevel: 'anonymous', handler: orderStatusHandler() });
app.http('tickets-roster', { route: 'tickets/roster', methods: ['GET'], authLevel: 'anonymous', handler: rosterHandler() });
app.http('tickets-manual', { route: 'tickets/manual', methods: ['POST'], authLevel: 'anonymous', handler: manualOrderHandler() });
app.http('tickets-receipt', { route: 'tickets/receipt', methods: ['GET', 'POST'], authLevel: 'anonymous', handler: receiptHandler() });
app.http('tickets-cancel', { route: 'tickets/cancel', methods: ['POST'], authLevel: 'anonymous', handler: cancelOrderHandler() });
app.http('square-webhook', { route: 'square-webhook', methods: ['POST'], authLevel: 'anonymous', handler: webhookHandler() });
