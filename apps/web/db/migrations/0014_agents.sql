CREATE TABLE "agents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"name" varchar(64) NOT NULL,
	"engine" varchar(16) NOT NULL,
	"provider_id" uuid,
	"model_id" varchar(200) NOT NULL,
	"effort" varchar(16),
	"instructions" text DEFAULT '' NOT NULL,
	"tool_access" varchar(8) NOT NULL,
	"web_search" boolean DEFAULT false NOT NULL,
	"backup_agent_id" uuid,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "plan_tokens_in" integer;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "plan_tokens_out" integer;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "agents" jsonb;--> statement-breakpoint
ALTER TABLE "chat_threads" ADD COLUMN "agent_id" uuid;--> statement-breakpoint
ALTER TABLE "llm_usage" ADD COLUMN "billing" varchar(8) DEFAULT 'api' NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_provider_id_llm_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "public"."llm_providers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agents_owner_name_uq" ON "agents" USING btree ("owner_id","name");--> statement-breakpoint
ALTER TABLE "chat_threads" ADD CONSTRAINT "chat_threads_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;