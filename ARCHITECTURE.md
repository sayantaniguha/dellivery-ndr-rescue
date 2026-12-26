# Architecture

Everything runs as one Node.js service (Fastify + TypeScript) on one Postgres database. What's built is listed under Feature status in the README.

## Diagram

```mermaid
flowchart LR
    TMS[(Dellivery TMS)]
    TMS -- webhook --> Ingest
    Ingest -- poll every minute --> TMS
    Ingest[NDR ingest] --> Engine

    Try[Try page] -- test NDR --> Ingest
    Chat[Customer web chat] <--> Engine
    Eval["/api/eval/*"] <--> Engine
    Console[Ops console] -- takeover, desk replies --> Engine

    Engine[Conversation engine] --> NLU["Rules first,<br/>then Gemini (PII masked)"]
    Brands[Brand rules] --> Engine
    Engine --> Outbox[TMS write outbox]
    Outbox -- Idempotency-Key --> TMS

    Engine --> DB[(Postgres)]
    Outbox --> DB
    DB -- list, timeline, metrics --> Console
```

1. A new NDR arrives by webhook or polling. The NDRs already in the feed the first time we poll are stored but not messaged.
2. The engine opens a conversation in the customer's language.
3. Each customer message is read, first by simple rules (STOP, yes/no, pincodes), then by Gemini for anything else. Gemini returns structured data: intent, day, slot, address parts.
4. Code checks the result against the business rules and the brand's rules (tone, what the bot may do, languages), and reads it back to the customer. Anything the brand hasn't allowed goes to the desk.
5. Only after the customer says yes is a write queued in the outbox and sent to the TMS. If the TMS doesn't answer, the customer is told it's being updated, and a background job re-sends the write 1, 2, 4 and 8 minutes later. It confirms with the customer when the write lands, or hands the chat to the desk if it never does.
6. If the customer goes quiet, they get one reminder after 30 minutes. Two hours after that, or the next time they go quiet, the chat goes to the desk. Nothing is sent between 9 PM and 9 AM; it waits for the morning.
7. The desk sees every chat in the console and can take one over. The bot then stays quiet, even when a delayed TMS write lands, until the desk hands it back.

## Test hooks

Enabled with `EVAL_HOOKS_ENABLED=true`:

- `POST /api/eval/conversations` with `{"awb", "tms_api_key"}` returns `{"conversation_id", "messages": [{"text"}]}`
- `POST /api/eval/conversations/{id}/messages` with `{"text"}` returns `{"messages": [{"text"}]}`, after any TMS write-back has finished

## Data model

| Table | What it holds |
|---|---|
| `tms_accounts` | Each TMS API key we act with (ours, plus ones sent to the test hooks), stored encrypted |
| `ndrs` | NDR events from the TMS, unique per account + `ndr_id` |
| `conversations` | One per NDR: state, language, what's been collected so far, pending and final outcome, takeover flag, reminder times |
| `messages` | Every message from the customer, bot, ops or system |
| `tms_writes` | Outbox of TMS writes, unique per account + Idempotency-Key, with status and attempts |
| `timeline_events` | Append-only history per shipment |
| `opt_outs` | Customers who sent STOP |
| `llm_calls` | Tokens and cost per LLM call (no prompt text), for cost per rescued shipment |

Schema: `src/db/schema.ts`. Migrations: `drizzle/`.

## Trade-offs

- **Code decides, the LLM only reads.** Gemini turns a message into structured data and never chooses an action or writes to the TMS. It's less flexible than a tool-calling agent, but writes are predictable, testable, and can't happen without a confirmation.
- **Rules first, Gemini only when they can't tell.** Rules answer most replies for free, but only when they're sure; anything else goes to Gemini rather than getting a guess. Addresses are read by the rules only and masked before Gemini, so they never leave our system.
- **The flow is a plain function.** It takes the conversation and the reading of a message, and returns the replies and at most one TMS write. The engine does the database and TMS calls around it. So each client rule (no Sundays, three days ahead, pincode before address, STOP is final) has its own test.
- **Replies come from fixed templates in four languages.** They're less natural than generated text, but the bot can't promise a discount, and Hindi and Tamil replies come out in their own scripts.
- **The Idempotency-Key is built from the NDR, the action and its payload.** The sandbox books again for every new key, so every retry, even after a restart, has to send the same one. The outbox stores the key before the first attempt.
- **Webhook plus polling.** The webhook is fast but drops events, so we poll as well. A full sweep is 40 requests, over a minute of budget. New NDRs are added at the end of the feed, so a normal poll reads only the last page or two, and a full sweep runs every 30 minutes in case pages shifted.
- **The webhook is only a hint.** It has no signature, so we take just the AWB from it and read the NDR back from the TMS with our own key. A fake AWB finds nothing.
- **The rate limiter counts requests in a rolling 60 seconds, per key.** It's stricter than a token bucket and never goes over 30 a minute. It works in memory, so the service runs as a single instance. Polling gets at most 21 of the 28 slots a minute, so a chat that starts mid-sweep doesn't wait.
- **Brand rules live in a JSON file in the repo.** A change is reviewed and deployed like code, and a bad file stops the app at startup instead of halfway through a chat. There's no screen to edit them yet.
- **Our own web chat, not WhatsApp.** No Meta approval needed, and testers can open it from the live link. The channel is behind one interface, so swapping it later is contained.
- **Postgres, with PGlite for local work.** Tests and development need no database server, and production uses a hosted Postgres.
- **Gemini free tier.** Cost is near zero, but it has rate limits and sometimes returns 503s. Rules handle the common replies without an LLM call, and the provider can be swapped in one place.
