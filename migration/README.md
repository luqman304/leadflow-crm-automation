# Zapier to n8n migration pack

A typical 15 step lead Zap, and the same thing in n8n. The n8n version is in [`n8n-workflow.json`](n8n-workflow.json) and
uses the shared LeadFlow workflows for the CRM, Slack and the sheet. It is covered by `tests/e2e-followup.test.mjs`.

| Step | In the Zap | Task billed | In n8n |
|---|---|---|---|
| 1 | Webhooks: new form entry | no | Webhook |
| 2 | Formatter: name in title case | no | Code |
| 3 | Formatter: phone number | no | Code |
| 4 | Filter: only with an email | no | If |
| 5 | Google Sheets: create row | yes | Save row, once per entry |
| 6 | HubSpot: create or update contact | yes | Save to CRM |
| 7 | Slack: new lead message | yes | Alert staff |
| 8 | Email: welcome | yes | Send email |
| 9 | Delay: 2 days | no | Wait |
| 10 | HubSpot: find contact | yes | Call a service |
| 11 | Filter: not contacted yet | no | If |
| 12 | Email: follow up | yes | Send email |
| 13 | Google Sheets: update row | yes | Save row |
| 14 | Delay: 1 day | no | Wait |
| 15 | Slack: call this lead | yes | Alert staff |

A lead that goes all the way costs 8 tasks. A lead contacted within 2 days costs 5.

Two differences, both on purpose: a form entry sent twice is handled once, and the message to the team falls back to email if
Slack is down.

## Monthly cost at the same volume

Worst case, every lead using 8 tasks. Zapier Professional prices from
[zapier.com/pricing](https://zapier.com/pricing.md), read on 28 December 2026, in US dollars.

| Leads a month | Tasks | Zapier tier | Billed yearly | Billed monthly | Self hosted n8n |
|---|---|---|---|---|---|
| 200 | 1,600 | 2,000 | $49 | $73.50 | server only |
| 500 | 4,000 | 5,000 | $89 | $133.50 | server only |
| 1,000 | 8,000 | 10,000 | $129 | $193.50 | server only |
| 5,000 | 40,000 | 50,000 | $289 | $433.50 | server only |

n8n's community edition has no charge per run, so the cost is the server, whatever the volume: put the client's hosting quote
here. A small virtual server is commonly in the range of $5 to $20 a month. Add the time somebody spends on updates and
backups, which Zapier includes in its price.

## Install

```bash
./scripts/deploy.sh --with-migration
```

## Not included

The Zapier side is a written specification, not a Zapier export. An export can only come from a Zapier account in which the
Zap has been built, so the side by side run in Zapier itself has not been done.
