# Walleyes For Tomorrow Bay of Green Bay Chapter: API

Small Node 22 Azure Functions that run as the **managed API** of the chapter's Azure Static Web App (Free plan). The contact form and CMS sign-in store nothing. Banquet ticket orders are stored in Azure Table Storage.

| Route | What it does |
| --- | --- |
| `POST /api/contact` | Contact and volunteer forms. Checks the Origin and validates input, then verifies Cloudflare Turnstile for this hostname and form type. Emails the chapter inbox through Azure Communication Services, with Reply-To set to the visitor. |
| `GET /api/contact-config` | Tells the browser whether the form is open and gives it the Turnstile site key. |
| `GET /api/auth` | Starts GitHub sign-in for Decap CMS, with a signed state. `?scope=tickets` asks only for `user:email` (ticket page helpers). |
| `GET /api/callback` | Finishes GitHub sign-in and hands the token to `/admin` with `postMessage`, restricted to `PUBLIC_ORIGIN`. |
| `GET /api/tickets/availability` | Whether online banquet sales are open, and how many seats are left. |
| `POST /api/tickets/checkout` | Order page: checks Turnstile, holds the seats for 45 minutes, saves the order and returns a Square checkout link. |
| `POST /api/square-webhook` | Square calls this when a payment completes or is refunded. Verifies Square's signature, marks the order paid, gives every seat a ticket number (WFT27-001...) and emails the buyer (blind copy to `CONTACT_INBOX`) and the chapter. |
| `GET /api/tickets/order?id=` | The thank-you page: order status and ticket numbers. The random order id is the only key. |
| `GET /api/tickets/roster` | Board only (site editors and ticket helpers): every order, or `?format=csv` for a one-row-per-seat roster. |
| `POST /api/tickets/manual` | Board only: record a mailed check, cash, in-person Square or complimentary order so it counts toward the seat cap. The chapter inbox always gets the order notice. With `sendEmail: true` the buyer also gets a receipt email (PDF receipt attached), with a blind copy to the chapter inbox. Optional `receivedOn` (YYYY-MM-DD, today in Green Bay if blank) is the date the check or cash came in. |
| `GET /api/tickets/receipt?id=` | Board only: PDF receipt of purchase for a paid order (buyer, packages, ticket numbers, amount, how and when it was paid). No check payee or mailing address is printed. |
| `POST /api/tickets/receipt` | Board only: `{ id, email }` emails the receipt with the PDF attached, blind copy to the chapter inbox. Saves the email on the order if it had none, and logs each send on the order (`receipts`). |
| `POST /api/tickets/cancel` | Board only: `{ id, reason }` cancels a check, cash, in-person or comp order recorded on the board page (a test, a typo, a bounced check). Frees its seats, drops it from totals, CSV, check-in and envelope lists; ticket numbers are not reused. Emails a note to the chapter inbox, not the buyer. Online orders are refunded in Square instead. |

## Banquet tickets

Packages, prices, the seat cap (`seatCapacity`) and the order deadline come from the website's `src/content/settings/banquet.json`, edited in `/admin`. The website's deploy workflow copies it to `api/banquet.json`. Prices are never taken from the browser.

- **Seat cap.** One inventory row holds seats sold, active 45-minute holds and the next ticket number. Every change uses the row's ETag, so simultaneous buyers can't oversell. When a hold expires its Square link is deleted. Gun Board packages take no seat.
- **Card fee coverage.** If the website's banquet entry sets `feeCoveragePercent` (0 to 10; 0 or missing turns it off), the order page offers an optional checkbox. When ticked (`coverFees: true`), the API adds one seatless line, *Card fee coverage (donation)*, worth that percent of the ticket subtotal, rounded to the cent. It is charged through Square with the order, shown in the emails and the CSV, and totalled as `feeCoverageCents` in the roster summary. Board orders never add it.
- **Board access.** Roster and manual-order calls send a GitHub token in the `X-GitHub-Token` header (Static Web Apps replaces `Authorization` before it reaches the managed API). Two kinds of token get in:
  - **Site editors:** the token Decap stores after `/admin` sign-in, with push access to `TICKETS_ADMIN_REPO` (default `mkrouse/walleyes-for-tomorrow`).
  - **Ticket helpers:** board members who should record and check tickets but not edit the site. Their GitHub usernames or email addresses go in the banquet entry's **Ticket page access** list (`ticketHelpers` in `banquet.json`). An email entry matches a *verified* email on their GitHub account, so the board can list someone before they make the account. They sign in on `/admin/tickets/` itself, which asks GitHub only for `user:email` (`/api/auth?scope=tickets`): read their profile and email addresses, nothing else. They need no repo access. Adding or removing a name takes effect with the next website deploy. Anyone else signed in gets a 403 that names their account.
- **Square setup.** In the Square Developer Console, create an application on the chapter's account. Copy its production access token and the location id. Under Webhooks, add a subscription to `<PUBLIC_ORIGIN>/api/square-webhook` for `payment.created`, `payment.updated`, `refund.created` and `refund.updated`, and copy its signature key. Try it end to end with `SQUARE_ENVIRONMENT=sandbox` and sandbox credentials first.

Related repositories:
- [walleyes-for-tomorrow](https://github.com/mkrouse/walleyes-for-tomorrow): the website. Its deploy workflow checks out this repo into `api/` and uploads both together.
- [walleyes-for-tomorrow-iac](https://github.com/mkrouse/walleyes-for-tomorrow-iac): Terraform that creates the app settings below.

## Configuration

These are Static Web App application settings, all set by Terraform:

| Setting | Purpose |
| --- | --- |
| `PUBLIC_ORIGIN` | Exact site origin, e.g. `https://greenbaywalleyesfortomorrow.org` |
| `CONTACT_INBOX` | The chapter's public inbox (news@greenbaywalleyesfortomorrow.org). Form emails go here, and ticket confirmations use it as Reply-To because `MAIL_SENDER` is a no-reply address. |
| `MAIL_SENDER`, `ACS_CONNECTION_STRING` | Azure Communication Services email |
| `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY` | Spam protection |
| `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET` | GitHub OAuth app for Decap. Set its callback URL to `<PUBLIC_ORIGIN>/api/callback`. |
| `TICKETS_STORAGE_CONNECTION` | Storage account for ticket orders |
| `SQUARE_ACCESS_TOKEN`, `SQUARE_LOCATION_ID` | Square application credentials (creates checkout links, reads orders) |
| `SQUARE_WEBHOOK_SIGNATURE_KEY` | From the Square webhook subscription |
| `SQUARE_ENVIRONMENT` | `production` (default) or `sandbox`. In sandbox, orders go to separate `sandbox*` tables and are accepted before the banquet is On sale, so the board can test with Square test cards. |
| `TICKETS_NOTIFY` | Optional: one more address for the order notice. `CONTACT_INBOX` always gets it, plus a blind copy of every buyer confirmation. |

The form stays closed (HTTP 503, with a friendly message on the page) until all the form settings are present. Sign-in stays closed until the OAuth settings are present. Online ticket sales stay closed until the ticket and Square settings are present and the banquet is set to On sale. Never commit `local.settings.json` or real keys: **this repository is public.**

## Deployment

Pushing here only runs the tests. The API goes live on the next website deploy: a push to the website repo, its daily scheduled run, or a manual run of its **Azure website** workflow, which accepts a `backend_ref` input. The website workflow also listens for a `repository_dispatch` of type `backend-updated`.

## Local development

```sh
npm ci
npm test
```

For an end-to-end run, use the SWA CLI and Azure Functions Core Tools with a private `local.settings.json` copied from `local.settings.example.json`. The example uses Cloudflare's published Turnstile test keys, which always pass.
