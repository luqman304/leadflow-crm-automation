# Case study: "We answer when we get off the roof"

*Demonstration project. Toit & Pierre Rénovation is a fictional company and all data is sample data.*

**The problem, in the owner's words.** "People ask for a quote on the website or on WhatsApp while we are on a roof. By the
time we answer, they have called someone else. And I never know who was supposed to call them back."

**Before.** Enquiries arrived in one mailbox and one phone. Nobody owned them, urgent leaks sat next to adverts, and the
customer list was filled in on Fridays, if at all.

**What was built.** Every enquiry is saved first. It is then sorted into urgent, quote request, question or spam, with a
score and a reason. The customer gets an answer in their own language, the lead goes into the CRM with a named owner, and
urgent ones reach that owner on Slack at once. If nobody acts, there is a reminder after one day and a last one after three.

**How it fails safely.** The lead is written down before anything clever happens to it. We cut off the CRM on purpose: the
customer was still answered, the team was alerted, the lead stayed in the sheet, and the CRM was filled in when access came
back. The AI, Slack and the sheet were each broken in the same way, and no lead was lost.

**Measured on 20 scripted enquiries, in a test environment with simulated outside services.**

| | |
|---|---|
| Leads lost | 0 |
| Duplicate contacts | 0 |
| Median time to reply | 2 to 3 seconds, before real network and AI time |
| Correct category | Not yet measured with the real model |

**Offer.** Test: a paid lead leak audit, credited against the build. Starter: one lead source, one CRM, instant reply and
alerts. Retainer: monitoring, tuning and a monthly lead report.

**Tools.** n8n, Claude, HubSpot, Microsoft Dynamics 365, WhatsApp Cloud API, Google Sheets, Slack.
