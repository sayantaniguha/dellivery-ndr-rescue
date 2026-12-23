# Dellivery NDR Rescue

When a cash-on-delivery order fails, this agent messages the customer on a WhatsApp-style chat in their language. It fixes what it can (a new slot, a corrected address, switching to prepaid) and writes the result back to Dellivery's TMS. The NDR desk can watch every conversation and take over.

Design notes: [ARCHITECTURE.md](ARCHITECTURE.md). Discovery: [docs/discovery.md](docs/discovery.md).

## Setup

Node.js 22 or newer.

```bash
npm install
cp .env.example .env
npm run dev
```

Fill in `.env`; every variable is listed in `.env.example`.

- `TMS_API_KEY`: create one with `POST https://d2fx6o52qv8n2b.cloudfront.net/v1/sandbox/tenants` and body `{"name": "..."}`
- `GEMINI_API_KEY` and `LLM_MODEL`: from Google AI Studio
- `DATABASE_URL`: leave it empty to use a local embedded database in `.data/`; use a Postgres URL in production
- `APP_SECRET`: any 32+ random characters; encrypts stored TMS keys
- `PUBLIC_BASE_URL`: the app's public URL; the TMS webhook is registered only when it's set (polling works without it)
- `EVAL_HOOKS_ENABLED=true` turns on the `/api/eval/*` test endpoints

Other commands: `npm test`, `npm run typecheck`, `npm run build` then `npm start`, and `npm run smoke:tms`, which checks the TMS client against the real sandbox.

## Test logins

None yet. Ops console logins will be added here once the console is built.

## Feature status

| | Requirement | Status |
|---|---|---|
| M1 | Discovery note | Done |
| M2 | TMS integration: retries, rate limiting, pagination, idempotent writes | Done: client, polling and webhook (webhook not yet tested from the live link) |
| M3 | Conversation agent | Not started |
| M4 | Write-back and timeline | Tables ready |
| M5 | Ops console | Not started |
| M6 | Safety: PII masking, no promises, STOP | Not started |
| G1 | Eval harness and cost per rescued shipment | Not started |
| G2 | Per-brand config | Not started |

## AI usage log

| Date | Tool | What for | How it was checked |
|---|---|---|---|
| 22 Dec | Claude Code | Project setup, probing the TMS sandbox, TMS client, rate limiter, first draft of the database schema | Unit tests against a fake TMS that injects failures; smoke test against the real sandbox |
| 22 Dec | Claude Code | Compared Gemini models on a Hinglish sample to pick `LLM_MODEL` | I checked the output |
| 23 Dec | Claude Code | Assisted with boilerplate and edge-case checks for the NDR poller, webhook, and encrypted TMS key storage design | Unit tests against the fake TMS; ran both against the real sandbox |
| 23 Dec | Claude Code | Generated reworded and held-out test message variations, and helped refine regex rules around my hybrid NLU, Gemini fallback, and PII masking architecture | `npm run eval:nlu`: 100% on the 279 sample replies, 97% on 36 held-out messages with Gemini |