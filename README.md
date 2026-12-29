# LeadFlow: every enquiry answered in under a minute

A business gets enquiries from its website and from WhatsApp. LeadFlow saves each one, sorts and scores it with AI,
answers the person in English or French, writes the lead into HubSpot or Dynamics 365 with an owner, and alerts that
owner when it matters. It runs on the client's own n8n.

The businesses in this repository, Toit & Pierre Rénovation and Clinique Lumière, are fictional. All data is sample data.

**Live:** https://leadflow-crm-automation.onrender.com (free hosting: the first visit can take a minute)

![The live site with HubSpot cut off: the customer is answered, the team is alerted, the lead is safe in the sheet](docs/live.jpg)

Send an enquiry, then see the reply, the CRM record, the sheet and the staff alert it caused. Cut the CRM off and send
another: the customer is still answered. Skip a day to see the reminders.

**What is real there:** the workflow files in this repository, run step by step, one private copy per visitor.
**What is not:** HubSpot, Google Sheets, Slack, WhatsApp and the mailbox are [stand-ins](sandbox/server.mjs), so nothing is
sent. Without an Anthropic key on the server, keyword rules choose the category instead of the AI, and the page says so.
n8n needs more memory than the free host has (about 640 MB against 512), so a [small runner](live/runner.mjs) executes the
same files there. The same 18 end-to-end tests pass on that runner and on real n8n.

## How it works

```mermaid
flowchart LR
  A[Web form or Tally] --> C[Save raw lead<br/>Google Sheet]
  B[WhatsApp] --> C
  C --> D[Raw record<br/>in the CRM]
  D --> E[AI category,<br/>score, reason]
  E --> F[Email and<br/>WhatsApp reply]
  F --> G[Qualified lead<br/>and owner in CRM]
  G --> H[Slack alert if<br/>urgent or 70+]
```

| Workflow | Job |
|---|---|
| Web form, WhatsApp | Entry points. WhatsApp messages are checked against Meta's signature. |
| Save raw lead | Gives the lead a stable id and saves it before any AI runs. |
| Qualify and answer | The main pipeline above. |
| Save to CRM | Looks for the person first, then creates or updates. HubSpot and Dynamics 365. |
| Call a service | Every outside call: timeout, retry with growing waits, clear errors. |
| Alert staff | Slack, or email when Slack is down. |
| Follow up reminders | One reminder at 24 hours and a last one at 72 if the owner has done nothing in the CRM. |
| Recover unfinished leads | Every 5 minutes: finishes interrupted leads and fills the CRM once it works again. |
| Health check | `GET /webhook/leadflow-health` answers 200 or 503. |
| Error handler | Alerts and logs when any workflow stops unexpectedly. |
| Settings | The configuration, written by `scripts/provision.mjs`. |

The Google Sheet is the admin view: tab **Leads** has status, category, score, owner and reply time first; tab **Log** has
one row per run.

## How it fails

| If this breaks | This happens |
|---|---|
| CRM login revoked or CRM down | Lead stays in the sheet, the customer is still answered, staff get an alert at once, the CRM is filled when it works again. |
| AI down or answering nonsense | One retry, then "general enquiry", score 50, flagged for review. The customer is still answered. |
| Google Sheet down | The lead goes to the CRM and in full into the alert. The row is created if the sheet returns during the run. |
| Slack down | Alerts go by email. |
| n8n restarts mid run | The recovery workflow picks the lead up within about 15 minutes, up to 3 tries, then asks for a person. |
| Same form sent twice | One lead, one reply. |

Known limits:

- If an email or WhatsApp message was sent and n8n died before noting it, recovery can send a second reply.
- A phone-only lead without WhatsApp permission cannot be answered automatically. Staff are told to call.
- The sheet comfortably holds a few thousand leads. Archive old rows after that.
- The web form is public. Put a rate limit in front of n8n (for example Cloudflare) before advertising it widely.

## Set up

You need Node 22 or newer and Docker. All accounts must belong to the client.

1. **Google Sheet.** Create an empty sheet. Open Extensions > Apps Script, paste [`apps-script/Code.gs`](apps-script/Code.gs),
   run `setup`, and copy the key it logs. Deploy as a web app (execute as you, access: anyone). Every call needs the key.
2. **CRM.**
   - HubSpot: create a private app with scopes `crm.objects.contacts.read`, `crm.objects.contacts.write`,
     `crm.schemas.contacts.read`, `crm.schemas.contacts.write`, `crm.objects.owners.read`. With the token in `.env`, run
     `node scripts/setup-hubspot.mjs`. It creates the lead fields and lists owner ids.
   - Dynamics 365: register an app in Entra ID with a client secret, then add it as an application user in the Power
     Platform admin centre with a role that can read, write, create and assign leads and read activities and users.
3. **Owners.** Put at least two in `config/<profile>.json` with their CRM ids and Slack member ids.
4. **Slack.** Create an app with the `chat:write` scope, install it, invite it to the channel.
5. **Mail.** Any SMTP account.
6. **Anthropic.** An API key.
7. **WhatsApp (optional).** In the Meta app set the webhook to `<n8n>/webhook/leadflow-whatsapp`, field `messages`, with your
   verify token. Submit a template named `lead_received` in `en` and `fr` with two variables, for example
   "Hello {{1}}, we have received your message about {{2}}. We will come back to you within one working day."
8. Copy `.env.example` to `.env`, fill it in, then:

```bash
./scripts/deploy.sh
```

9. Open n8n and create its owner account straight away: until then anybody who finds the address can.
10. Point UptimeRobot, or any monitor, at `/webhook/leadflow-health` every 5 minutes, using a GET (keyword) monitor that
    looks for `"status":"ok"`.

The landing page is on port 8080, n8n on 5678. Set `N8N_ADDRESS` and `SITE_ADDRESS` to domains for HTTPS, which WhatsApp and
real visitors require. To use Tally, set `site.tally_form_id` and point the Tally webhook at `<n8n>/webhook/leadflow-form`.

### Without the script

The files in [`workflows/`](workflows) import into any n8n 2.x with `n8n import:workflow --separate --input=workflows`. They
contain dummy settings and no secrets. Use the command line, not the editor, so that workflow ids are kept.

## Configuration

| Where | What |
|---|---|
| `config/<profile>.json` | Business name, owners, category rules, reply texts, alert score, reminder hours, page text |
| `.env` | Accounts, keys, addresses, which profile and which CRM |

Choose the clinic with `PROFILE=clinic`, the CRM with `CRM=hubspot` or `CRM=dynamics`. Run `deploy.sh` after any change.

## Tests

```bash
npm test
npm run test:live
npm run test:site
N8N_BIN=/path/to/n8n npm run test:e2e
npm run evaluate
```

- `npm test`: the logic on its own.
- `test:e2e`: starts real n8n instances with these workflows, against [`sandbox/server.mjs`](sandbox/server.mjs), which copies
  the request formats of each service and can break any of them on demand. The ledger runs the real `Code.gs`.
- `test:live`: the same end-to-end tests on the small runner behind the live page. It needs no n8n.
- `test:site`: a visitor's path through the live page.
- `evaluate`: sends the 20 scripted enquiries to the real model and checks for at least 18 correct categories.

[CI](.github/workflows/ci.yml) runs all but the last on every push, with real n8n, and tests the live page in a container held
to the free host's 512 MB of memory and 0.1 processor. `npm run live` starts the page on port 10000.

### Results

| Acceptance test | Result |
|---|---|
| Leads lost, 20 enquiries | 0 |
| Duplicate CRM contacts | 0 |
| Revoked CRM login | Alert fired, lead intact, CRM filled afterwards |
| Median reply time | 2 to 3 seconds against the sandbox, which answers instantly. Not yet measured with real services. |
| Category agreement | **Not yet measured.** Needs an Anthropic key and `npm run evaluate`. |

Not yet run: the Docker deployment on a fresh machine, and any test against live HubSpot, Dynamics 365, Slack, WhatsApp or
Google Sheets accounts.

## Handing over to a client

1. The client creates every account above in their own name and gives you access.
2. Deploy to the client's server with their `.env`.
3. Send one test lead of each kind and check the sheet, the CRM and Slack.
4. Turn off a CRM token, send a lead, show the client the alert, turn it back on.
5. Remove your own access. Nothing runs on your accounts.

## Personal data

- The model receives the message text and postcode, not the name, email or phone fields. People may still write personal
  details in the message.
- n8n deletes run data after 7 days. The sheet and CRM keep leads until the client deletes them.
- The clinic profile asks visitors not to send medical details, never repeats their need in a reply, and gives no medical
  advice. A real clinic needs data processing agreements with each provider before going live.
