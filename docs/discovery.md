# Discovery: NDR rescue pilot

Based on Ritu's brief, the kick-off call with Ritu, Karan and Fatima, the pilot pack data, and testing the TMS sandbox.

## Users

- **Customers** whose COD delivery failed. They want it sorted without a phone call, in their own language (English, Hindi, Hinglish or Tamil).
- **NDR desk**, 40 agents in Gurugram, led by Fatima. They need to see every conversation and step in when the bot can't help.
- **Ritu**, Head of Last-Mile Ops. She needs the RTO rate down, and a cost per rescued shipment she can take to finance.
- **Karan's TMS team.** We must stay under their rate limit and never double-book a re-attempt.

## Today's process

1. A courier fails a COD delivery and the TMS logs an NDR.
2. The NDR goes into a spreadsheet and someone on the desk calls the customer.
3. They reach about 35% of customers, usually after the courier has already marked the shipment for return.
4. Whatever they learn is typed into the TMS by hand.

18% of COD orders fail on the first attempt. The RTO rate on pilot brands is 31%, and each RTO costs the brand ₹150–200.

In the 2,000 sample NDRs: not reachable 38%, address problems 23%, future delivery requested 14%, refused 13%, no cash 12%. About 31% have no preferred language on record.

## Success metrics

| Metric | Now | Target (4 weeks) |
|---|---|---|
| RTO rate, pilot brands | 31% | under 24% |
| Re-attempt success | not tracked | over 70% |
| Median time to resolve | hours to days | under 2 hours |
| Cost per rescued shipment | n/a | ₹10 or less |

These should stay at zero from day one: double-booked re-attempts, messages after STOP, and promised discounts.

Measuring re-attempt success needs delivery outcomes from the TMS, and the sandbox doesn't expose them yet.

## Scope

**In:** COD NDRs for all five reason codes. A WhatsApp-style web chat. English, Hindi, Hinglish and Tamil. The four fixes: new delivery slot, corrected address, switch to prepaid, and return (RTO) when the customer insists. One reminder, then hand-off to the desk. An ops console with takeover and metrics. STOP opt-out. PII masking.

**Not in:**
- The real WhatsApp Business API, which needs Meta approval.
- Refunds, discounts or free delivery, which are never offered.
- Changing the order itself.
- Prepaid NDRs.
- Voice calls.
- Other languages.

## Risks

| Risk | What we do about it |
|---|---|
| A retry double-books a re-attempt | The sandbox books again for every new Idempotency-Key, so the key is built from the action, not the attempt |
| The TMS is flaky and slow (random 500s, 30 req/min, 50 NDRs per page) | Retry with backoff; writes go ahead of polling |
| The webhook drops events | Poll as well |
| The bot gets the day or slot wrong | Read it back to the customer before writing; dates and pincodes are checked in code |
| Customer data reaches the LLM | Mask name, phone and address before every prompt and log |
| Messaging after STOP, or spamming | Check opt-out before every message; send one reminder only |
| The bot promises a discount | Replies come from fixed templates |
| "I never ordered this," but a relative did | Confirm once, and mark RTO only if they insist |
| The TMS accepts a re-attempt after an RTO | One final outcome per conversation, enforced on our side |
