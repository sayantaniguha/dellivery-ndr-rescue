# Dellivery NDR Rescue

When a cash-on-delivery order fails, this agent messages the customer on a WhatsApp-style chat in their language. It fixes what it can (a new slot, a corrected address, switching to prepaid) and writes the result back to Dellivery's TMS. The NDR desk can watch every conversation and take over.

Live: https://dellivery-ndr-rescue-8flb.onrender.com. Pick a failure reason and a language, then chat as the customer in one tab and watch the ops console in another.

Design notes: [ARCHITECTURE.md](ARCHITECTURE.md). Discovery: [docs/discovery.md](docs/discovery.md).

## Setup

Node.js 22 or newer.

```bash
npm install
cp .env.example .env
npm run dev
```

Fill in `.env`; every variable is listed in `.env.example`.

- `TMS_API_KEY`: create one with `POST https://em6eedf3kv.ap-south-1.awsapprunner.com/v1/sandbox/tenants` and body `{"name": "..."}`
- `GEMINI_API_KEY` and `LLM_MODEL`: from Google AI Studio
- `DATABASE_URL`: leave it empty to use a local embedded database in `.data/`; use a Postgres URL in production (for Supabase, the session pooler URL ending in `?sslmode=verify-full&sslrootcert=certs/supabase-ca.crt`)
- `APP_SECRET`: any 32+ random characters; encrypts stored TMS keys
- `PUBLIC_BASE_URL`: the app's public URL; the TMS webhook is registered only when it's set (polling works without it)
- `EVAL_HOOKS_ENABLED=true` turns on the `/api/eval/*` test endpoints
- `OPS_USERS`: console logins as `name:password,name2:password2`; left empty, the test logins below work locally and the console stays closed in production

Other commands: `npm test`, `npm run typecheck`, `npm run build` then `npm start`, and `npm run smoke:tms`, which checks the TMS client against the real sandbox.

Deploy: `render.yaml` is a Render Blueprint. The secrets are entered in the Render dashboard.

Evals: `npm run eval:nlu` scores how replies are read. `npm run eval:conversations` plays all 300 sample conversations end to end against a fake TMS and scores what ends up in the TMS. Add `-- --chaos` for random TMS errors, lost responses and outages, or `-- --llm` to use Gemini.

## Test logins

Ops console at `/console`: user `desk` or `ritu`, password `rescue-demo`. Both are test accounts; set your own with `OPS_USERS`.

## Feature status

| | Requirement | Status |
|---|---|---|
| M1 | Discovery note | Done |
| M2 | TMS integration: retries, rate limiting, pagination, idempotent writes | Done: client, polling and webhook, tested from the live link |
| M3 | Conversation agent | Done: each new NDR opens a conversation; re-attempt, address, prepaid, return, STOP, abuse, off-topic and discount requests, in English, Hinglish, Hindi and Tamil. A silent customer gets one reminder, then goes to the desk |
| M4 | Write-back and timeline | Done: writes only after the customer confirms, through an outbox; writes the TMS didn't answer are retried in the background; timeline recorded |
| M5 | Ops console | Done: live list with status, brand and reason filters; chat, timeline and TMS writes per shipment; takeover and hand-back; contacted, replied, resolved, rescued % and median time to resolve |
| M6 | Safety: PII masking, no promises, STOP | Done: names, phones and addresses masked before Gemini, and logs never include message text; fixed reply templates; STOP calls the TMS opt-out and the bot stays silent after |
| G1 | Eval harness and cost per rescued shipment | Done: 300/300 sample outcomes, 0 double bookings with TMS errors and outages. On wording it hasn't seen, rules alone read 36/36 held-out and 49/50 reworded messages, and 100% of both with Gemini; of 14 new conversations played on the live link, 12 were right first time and the other 2 after a fix. ₹0.31 per rescued shipment on the samples (target ₹10), almost all of it WhatsApp templates (opening, reminder, hand-off notice); the rules read every sample reply, so Gemini cost nothing there. The console shows the live figure with its breakdown. Prices are in `src/costs.ts` |
| G2 | Per-brand config | Done: `config/brands.json` sets each brand's tone (greet by first name or not), what the bot may do on its own and the languages it may use. Anything not allowed goes to the desk, a cash-only brand is never offered online payment, and a language the brand hasn't approved falls back to one it has. The three brands set up there are examples, and the Try page can open a chat for each. The eval uses the default rules, since the sample outcomes assume the bot may do everything |
| Bonus | Pincode serviceability check | Done: a new pincode is checked with the TMS before the address is read back |
| Bonus | Replies in Hindi or Tamil script | Done: Hindi in Devanagari and Tamil in Tamil script, as well as English and Hinglish |
| Bonus | Outbound voice call | Not built |

## AI usage log

| Date | Tool | What for | How it was checked |
|---|---|---|---|
| 22 Dec | Claude Code | Project setup, probing the TMS sandbox, TMS client, rate limiter, first draft of the database schema | Unit tests against a fake TMS that injects failures; smoke test against the real sandbox |
| 22 Dec | Claude Code | Compared Gemini models on a Hinglish sample to pick `LLM_MODEL` | I checked the output |
| 23 Dec | Claude Code | Assisted with boilerplate and edge-case checks for the NDR poller, webhook, and encrypted TMS key storage design | Unit tests against the fake TMS; ran both against the real sandbox |
| 23 Dec | Claude Code | Generated reworded and held-out test message variations, and helped refine regex rules around my hybrid NLU, Gemini fallback, and PII masking architecture | `npm run eval:nlu`: 100% on the 279 sample replies, 97% on 36 held-out messages with Gemini |
| 23 Dec | Claude Code | Drafted multilingual reply templates in English, Hinglish, Hindi and Tamil, scaffolded test endpoints/eval scripts around my conversation flow, and an end-to-end eval of the sample conversations | `npm run eval:conversations`: 279/279 sample outcomes correct, no shipment written twice with TMS errors injected; played 5 conversations on the real sandbox, which found 2 bugs that were then fixed |
| 24 Dec | Claude Code | Background retry of TMS writes that got no answer, with tests, and TMS outages added to the chaos eval | Unit tests against the fake TMS; `npm run eval:conversations -- --chaos`: TMS down through 22 writes, all 22 finished by the retry job, no shipment written twice |
| 24 Dec | Claude Code | One reminder for customers who go quiet, then hand-off to the desk, with no messages at night; no-reply samples added to the eval | Unit tests with a manual clock; `npm run eval:conversations`: 300/300 sample outcomes, including all 21 no-reply ones |
| 24 Dec | Claude Code | Render and Supabase deploy setup, and opening a conversation for each new NDR without messaging the ones already in the feed | Unit tests for the backlog rule; on the live app, a new sandbox NDR came in by webhook within seconds |
| 26 Dec | Claude Code | UI+Integrating my Customer web chat, ops console with takeover, and the Try page that opens a test chat | Unit tests for the chat, login, takeover and hand-back; used all three pages locally against the real sandbox, which showed the bot would talk over the desk if a delayed TMS write landed during a takeover (fixed) |
| 26 Dec | Claude Code | Cost per rescued shipment: Gemini priced per call from its token counts, WhatsApp templates counted, shown in the console and the eval | Unit test for the pricing; checked the console figure against the eval run by hand |
| 26 Dec | Claude Code | Guidance around Per-brand rules for tone, allowed actions and languages, applied in the flow, the templates and the console | Unit tests for each rule; on a local run, a Wakefit refusal went to the desk and a cash-only brand wasn't offered online payment |
| 26 Dec | Claude Code | Played 14 new conversations on the live link through the test hooks, then suggested how to fix what they found: an address chat that kept asking for the same thing, and rules that missed some STOP, discount and refusal wording when Gemini isn't there to help | 12 of 14 right on the first run; the 2 address chats looped instead of going to the desk (fixed, with tests). Rules alone now read all 36 held-out messages |
| 26 Dec | Claude Code | After my incognito check of the console, helped fit it to laptop and phone screens, match the list labels to the filter tabs, and fix an address in another city being saved with the old city | Unit tests for the tabs and the city; looked at the console, chat and Try page at laptop and phone sizes locally; on the live link, a Chennai address on a Jaipur shipment was saved with city Chennai |
