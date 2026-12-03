# Walleyes for Tomorrow — Green Bay Chapter: API

Node 22 Azure Functions for the chapter website: newsletter interest, inquiries, the member directory, record deletion and aggregate counts. It runs as the **managed API** of an Azure Static Web App.

Related repositories:
- [walleyes-for-tomorrow](https://github.com/mkrouse/walleyes-for-tomorrow): static website. Its deploy workflow checks out this repo into `api/` and uploads both together.
- [walleyes-for-tomorrow-iac](https://github.com/mkrouse/walleyes-for-tomorrow-iac): Azure infrastructure and app settings.

> **Never deploy this API as a standalone public Functions app.** It relies on the Static Web App's authenticated principal header and its restricted route enforcement.

## Deployment

Pushing here runs the tests only. The API goes live on the next website deploy: a push to the website repo, its daily scheduled run, or a manual run of its **Azure website** workflow (which accepts a `backend_ref` input). The website workflow also listens for a `repository_dispatch` event of type `backend-updated`, so a deploy can be triggered from here later with a token that has access to the website repo.

## Configuration

All configuration comes from Static Web App application settings, set by the infrastructure template. See `local.settings.example.json` for the full list. Never commit `local.settings.json` or real keys: this repository is public.

## Data

The `records` container partitions on `/kind`:

| Kind | Stored fields | Purpose |
| --- | --- | --- |
| `newsletter` | normalized email, optional first name, consent timestamp/version, source, created timestamp, status | Newsletter interest, or Brevo double opt-in when configured |
| `member` | first/last name, email, optional city, status, created/updated timestamps | Private chapter directory |

Newsletter record IDs are deterministic email hashes to avoid duplicate signups. The hashes are still private data. Members use random IDs. Membership and email consent are kept separate.

Collection is deliberately minimal: no payments, birthdates, mailing addresses or passwords. Records don't expire automatically. Decide on a retention period before launch.

## Admin routes

- `GET /api/admin/members`: up to 50 records, with an opaque `cursor` query parameter for the next page.
- `POST /api/admin/members`: validated member creation.
- `GET /api/admin/summary`: counts by kind and status.
- `DELETE /api/admin/record?kind=member&id=...`: remove a member record.
- `DELETE /api/admin/record?kind=newsletter&id=...`: fulfill a newsletter removal request using the exact record ID.

## Newsletter delivery

Without a mail provider, the form records **interest** only and sends no email. With `NEWSLETTER_PROVIDER=brevo` and the Brevo settings filled in, signups go through Brevo double opt-in. Before any bulk sending, confirm unsubscribe handling, sender-domain verification and a chapter contact identity.

## Local development

```sh
npm ci
npm test
node --check src/index.js
```

For full local integration, use the SWA CLI and Azure Functions Core Tools with a private `local.settings.json` copied from `local.settings.example.json`.
