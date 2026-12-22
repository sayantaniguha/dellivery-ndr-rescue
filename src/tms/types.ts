import { z } from "zod";

// Shapes as returned by the TMS sandbox.

export const reasonCodes = [
  "CUSTOMER_NOT_REACHABLE",
  "ADDRESS_ISSUE",
  "FUTURE_DELIVERY_REQUESTED",
  "CUSTOMER_REFUSED",
  "COD_NOT_READY",
] as const;
export type ReasonCode = (typeof reasonCodes)[number];

export const slots = ["morning", "afternoon", "evening"] as const;
export type Slot = (typeof slots)[number];

export const addressSchema = z.object({
  line1: z.string(),
  landmark: z.string().nullish(),
  city: z.string(),
  pincode: z.string(),
});
export type Address = z.infer<typeof addressSchema>;

export const ndrEventSchema = z.object({
  ndr_id: z.string(),
  awb: z.string(),
  brand: z.string(),
  // Keep unknown codes instead of failing the whole page; the agent hands them to ops.
  reason_code: z.string(),
  courier_remark: z.string().nullish(),
  attempt_no: z.number().int(),
  attempted_at: z.string(),
  payment_mode: z.string(),
  cod_amount: z.number(),
  customer: z.object({
    name: z.string(),
    phone: z.string(),
    preferred_language: z.string().nullish(),
  }),
  address: addressSchema,
  items: z.array(z.object({ sku: z.string(), name: z.string(), qty: z.number() })).default([]),
  // Present only on `?awb=` lookups.
  status: z.enum(["open", "closed"]).optional(),
});
export type NdrEvent = z.infer<typeof ndrEventSchema>;

export const ndrPageSchema = z.object({
  data: z.array(ndrEventSchema),
  page: z.number().int(),
  per_page: z.number().int(),
  total: z.number().int(),
  next_page: z.number().int().nullable(),
});
export type NdrPage = z.infer<typeof ndrPageSchema>;

export const shipmentStatusSchema = z.string(); // NDR | REATTEMPT_SCHEDULED | RTO_CONFIRMED | ...

export const nextAttemptSchema = z.object({ date: z.string(), slot: z.string() }).nullable();

export const timelineEntrySchema = z.object({
  at: z.string(),
  event: z.string(),
  detail: z.string().nullish(),
});

export const shipmentSchema = z.object({
  awb: z.string(),
  brand: z.string(),
  status: shipmentStatusSchema,
  payment_mode: z.string(),
  cod_amount: z.number(),
  address: addressSchema,
  next_attempt: nextAttemptSchema,
  opted_out: z.boolean(),
  timeline: z.array(timelineEntrySchema),
});
export type Shipment = z.infer<typeof shipmentSchema>;

/** What every write endpoint returns: the shipment summary without its timeline. */
export const writeResultSchema = z.object({
  awb: z.string(),
  status: shipmentStatusSchema,
  next_attempt: nextAttemptSchema,
  address: addressSchema,
  payment_mode: z.string(),
  payment_link: z.string().nullish(),
  opted_out: z.boolean(),
});
export type WriteResult = z.infer<typeof writeResultSchema>;

export const pincodeSchema = z.object({
  pincode: z.string(),
  valid: z.boolean(),
  serviceable: z.boolean(),
});
export type PincodeCheck = z.infer<typeof pincodeSchema>;

export const errorBodySchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});

/** The business actions we write to the TMS. Names mirror the TMS endpoints. */
export type WriteAction = "reattempt" | "address" | "payment-mode" | "rto" | "opt-out";
