# Walleyes For Tomorrow Bay of Green Bay Chapter: API

Two small Node 22 Azure Functions that run as the **managed API** of the chapter's Azure Static Web App (Free plan). There is no database, and nothing is stored.

| Route | What it does |
| --- | --- |
| `POST /api/contact` | Contact and volunteer forms. Checks the Origin and validates input, then verifies Cloudflare Turnstile for this hostname and form type. Emails the chapter inbox through Azure Communication Services, with Reply-To set to the visitor. |
| `GET /api/contact-config` | Tells the browser whether the form is open and gives it the Turnstile site key. |
| `GET /api/auth` | Starts GitHub sign-in for Decap CMS, with a state cookie. |
| `GET /api/callback` | Finishes GitHub sign-in and hands the token to `/admin` with `postMessage`, restricted to `PUBLIC_ORIGIN`. |

Related repositories:
- [walleyes-for-tomorrow](https://github.com/mkrouse/walleyes-for-tomorrow): the website. Its deploy workflow checks out this repo into `api/` and uploads both together.
- [walleyes-for-tomorrow-iac](https://github.com/mkrouse/walleyes-for-tomorrow-iac): Terraform that creates the app settings below.

## Configuration

These are Static Web App application settings, all set by Terraform:

| Setting | Purpose |
| --- | --- |
| `PUBLIC_ORIGIN` | Exact site origin, e.g. `https://greenbaywalleyesfortomorrow.org` |
| `CONTACT_INBOX` | Where form emails go |
| `MAIL_SENDER`, `ACS_CONNECTION_STRING` | Azure Communication Services email |
| `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY` | Spam protection |
| `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET` | GitHub OAuth app for Decap. Set its callback URL to `<PUBLIC_ORIGIN>/api/callback`. |

The form stays closed (HTTP 503, with a friendly message on the page) until all the form settings are present. Sign-in stays closed until the OAuth settings are present. Never commit `local.settings.json` or real keys: **this repository is public.**

## Deployment

Pushing here only runs the tests. The API goes live on the next website deploy: a push to the website repo, its daily scheduled run, or a manual run of its **Azure website** workflow, which accepts a `backend_ref` input. The website workflow also listens for a `repository_dispatch` of type `backend-updated`.

## Local development

```sh
npm ci
npm test
```

For an end-to-end run, use the SWA CLI and Azure Functions Core Tools with a private `local.settings.json` copied from `local.settings.example.json`. The example uses Cloudflare's published Turnstile test keys, which always pass.
