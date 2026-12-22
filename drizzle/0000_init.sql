CREATE TABLE "conversations" (
	"id" text PRIMARY KEY NOT NULL,
	"ndr_row_id" integer NOT NULL,
	"channel" text NOT NULL,
	"chat_token" text NOT NULL,
	"state" text DEFAULT 'OPENED' NOT NULL,
	"language" text,
	"pending_outcome" jsonb,
	"outcome" jsonb,
	"human_takeover" boolean DEFAULT false NOT NULL,
	"taken_over_by" text,
	"clarify_count" integer DEFAULT 0 NOT NULL,
	"reminder_due_at" timestamp with time zone,
	"reminder_sent_at" timestamp with time zone,
	"handoff_due_at" timestamp with time zone,
	"last_customer_message_at" timestamp with time zone,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversations_chat_token_unique" UNIQUE("chat_token")
);
--> statement-breakpoint
CREATE TABLE "llm_calls" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"conversation_id" text,
	"model" text NOT NULL,
	"purpose" text NOT NULL,
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"cost_inr" numeric(12, 6) DEFAULT 0 NOT NULL,
	"latency_ms" integer NOT NULL,
	"ok" boolean NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "messages" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"conversation_id" text NOT NULL,
	"author" text NOT NULL,
	"text" text NOT NULL,
	"meta" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ndrs" (
	"id" serial PRIMARY KEY NOT NULL,
	"tms_account_id" integer NOT NULL,
	"ndr_id" text NOT NULL,
	"awb" text NOT NULL,
	"brand" text NOT NULL,
	"reason_code" text NOT NULL,
	"courier_remark" text,
	"attempt_no" integer NOT NULL,
	"attempted_at" timestamp with time zone NOT NULL,
	"cod_amount" numeric(10, 2) NOT NULL,
	"preferred_language" text,
	"customer_name" text NOT NULL,
	"customer_phone" text NOT NULL,
	"address" jsonb NOT NULL,
	"items" jsonb NOT NULL,
	"source" text NOT NULL,
	"raw" jsonb NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "opt_outs" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"tms_account_id" integer NOT NULL,
	"awb" text NOT NULL,
	"phone_hash" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "timeline_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"tms_account_id" integer NOT NULL,
	"awb" text NOT NULL,
	"conversation_id" text,
	"type" text NOT NULL,
	"data" jsonb,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tms_accounts" (
	"id" serial PRIMARY KEY NOT NULL,
	"fingerprint" text NOT NULL,
	"encrypted_key" text NOT NULL,
	"label" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tms_accounts_fingerprint_unique" UNIQUE("fingerprint")
);
--> statement-breakpoint
CREATE TABLE "tms_writes" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"conversation_id" text,
	"tms_account_id" integer NOT NULL,
	"awb" text NOT NULL,
	"action" text NOT NULL,
	"payload" jsonb NOT NULL,
	"idempotency_key" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"response" jsonb,
	"next_attempt_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"confirmed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_ndr_row_id_ndrs_id_fk" FOREIGN KEY ("ndr_row_id") REFERENCES "public"."ndrs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "llm_calls" ADD CONSTRAINT "llm_calls_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ndrs" ADD CONSTRAINT "ndrs_tms_account_id_tms_accounts_id_fk" FOREIGN KEY ("tms_account_id") REFERENCES "public"."tms_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "opt_outs" ADD CONSTRAINT "opt_outs_tms_account_id_tms_accounts_id_fk" FOREIGN KEY ("tms_account_id") REFERENCES "public"."tms_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "timeline_events" ADD CONSTRAINT "timeline_events_tms_account_id_tms_accounts_id_fk" FOREIGN KEY ("tms_account_id") REFERENCES "public"."tms_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "timeline_events" ADD CONSTRAINT "timeline_events_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tms_writes" ADD CONSTRAINT "tms_writes_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tms_writes" ADD CONSTRAINT "tms_writes_tms_account_id_tms_accounts_id_fk" FOREIGN KEY ("tms_account_id") REFERENCES "public"."tms_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "conversations_state" ON "conversations" USING btree ("state");--> statement-breakpoint
CREATE INDEX "conversations_reminder_due" ON "conversations" USING btree ("reminder_due_at");--> statement-breakpoint
CREATE UNIQUE INDEX "conversations_one_per_ndr" ON "conversations" USING btree ("ndr_row_id");--> statement-breakpoint
CREATE INDEX "llm_calls_conversation" ON "llm_calls" USING btree ("conversation_id");--> statement-breakpoint
CREATE INDEX "messages_conversation" ON "messages" USING btree ("conversation_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "ndrs_account_ndr_id" ON "ndrs" USING btree ("tms_account_id","ndr_id");--> statement-breakpoint
CREATE INDEX "ndrs_awb" ON "ndrs" USING btree ("awb");--> statement-breakpoint
CREATE UNIQUE INDEX "opt_outs_account_awb" ON "opt_outs" USING btree ("tms_account_id","awb");--> statement-breakpoint
CREATE INDEX "opt_outs_phone" ON "opt_outs" USING btree ("phone_hash");--> statement-breakpoint
CREATE INDEX "timeline_awb" ON "timeline_events" USING btree ("tms_account_id","awb","at");--> statement-breakpoint
CREATE UNIQUE INDEX "tms_writes_account_idem_key" ON "tms_writes" USING btree ("tms_account_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "tms_writes_pending" ON "tms_writes" USING btree ("status","next_attempt_at");