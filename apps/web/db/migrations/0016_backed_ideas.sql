CREATE TABLE "brief_research" (
	"brief_id" uuid NOT NULL,
	"symbol" varchar(32) NOT NULL,
	"run_id" uuid,
	"started" boolean DEFAULT false NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "brief_research_brief_id_symbol_pk" PRIMARY KEY("brief_id","symbol")
);
--> statement-breakpoint
CREATE TABLE "idea_candidates" (
	"screened_on" date NOT NULL,
	"symbol" varchar(32) NOT NULL,
	"name" text NOT NULL,
	"score" double precision NOT NULL,
	"facts" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "idea_candidates_screened_on_symbol_pk" PRIMARY KEY("screened_on","symbol")
);
--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "origin" text DEFAULT 'research' NOT NULL;--> statement-breakpoint
ALTER TABLE "briefs" ADD COLUMN "draft" jsonb;--> statement-breakpoint
ALTER TABLE "briefs" ADD COLUMN "publish_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "briefs" ADD COLUMN "publish_by" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "brief_research" ADD CONSTRAINT "brief_research_brief_id_briefs_id_fk" FOREIGN KEY ("brief_id") REFERENCES "public"."briefs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "brief_research" ADD CONSTRAINT "brief_research_run_id_agent_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."agent_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "brief_research_started_idx" ON "brief_research" USING btree ("created_at") WHERE started;--> statement-breakpoint
CREATE INDEX "briefs_checking_idx" ON "briefs" USING btree ("publish_by") WHERE status = 'checking';