CREATE TABLE "advice_calls" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"brief_id" uuid NOT NULL,
	"symbol" varchar(32) NOT NULL,
	"action" text NOT NULL,
	"confidence" integer NOT NULL,
	"reason" text NOT NULL,
	"invalidation" text NOT NULL,
	"price_at_call" numeric,
	"currency" text,
	"benchmark_symbol" text,
	"benchmark_at_call" numeric,
	"qty" numeric,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"superseded_at" timestamp with time zone,
	"proposal_id" uuid,
	"owner_response" text
);
--> statement-breakpoint
CREATE TABLE "advice_grades" (
	"call_id" uuid NOT NULL,
	"horizon" integer NOT NULL,
	"graded_on" date NOT NULL,
	"symbol_return_pct" numeric NOT NULL,
	"benchmark_return_pct" numeric NOT NULL,
	"outcome" text NOT NULL,
	CONSTRAINT "advice_grades_call_id_horizon_pk" PRIMARY KEY("call_id","horizon")
);
--> statement-breakpoint
CREATE TABLE "briefs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slot_key" text NOT NULL,
	"kind" text NOT NULL,
	"market" text,
	"local_date" date NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"claim_generation" integer DEFAULT 0 NOT NULL,
	"lease_until" timestamp with time zone,
	"trigger" jsonb,
	"content" jsonb,
	"sources" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "briefs_slot_key_unique" UNIQUE("slot_key")
);
--> statement-breakpoint
CREATE TABLE "evidence" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"fingerprint" text NOT NULL,
	"title" text NOT NULL,
	"url" text NOT NULL,
	"publisher" text,
	"kind" text NOT NULL,
	"symbols" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"published_at" timestamp with time zone,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"excerpt" text,
	CONSTRAINT "evidence_fingerprint_unique" UNIQUE("fingerprint")
);
--> statement-breakpoint
ALTER TABLE "order_proposals" ADD COLUMN "decision_reason" text;--> statement-breakpoint
ALTER TABLE "advice_calls" ADD CONSTRAINT "advice_calls_brief_id_briefs_id_fk" FOREIGN KEY ("brief_id") REFERENCES "public"."briefs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "advice_calls" ADD CONSTRAINT "advice_calls_proposal_id_order_proposals_id_fk" FOREIGN KEY ("proposal_id") REFERENCES "public"."order_proposals"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "advice_grades" ADD CONSTRAINT "advice_grades_call_id_advice_calls_id_fk" FOREIGN KEY ("call_id") REFERENCES "public"."advice_calls"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "advice_calls_open_idx" ON "advice_calls" USING btree ("symbol") WHERE superseded_at is null;--> statement-breakpoint
CREATE INDEX "briefs_due_idx" ON "briefs" USING btree ("due_at") WHERE status in ('pending', 'running');