ALTER TABLE "advice_grades" ADD COLUMN "entry_price" numeric;--> statement-breakpoint
-- Keep history whole: a second automatic row for a day becomes a manual one.
UPDATE "investment_snapshots" SET "source" = 'manual' WHERE "id" IN (
  SELECT "id" FROM (
    SELECT "id", row_number() OVER (PARTITION BY ("captured_at" at time zone 'UTC')::date ORDER BY "captured_at", "id") AS n
    FROM "investment_snapshots" WHERE "source" = 'auto'
  ) ranked WHERE n > 1
);--> statement-breakpoint
-- Keep history whole: a second automatic row for a day becomes a manual one.
UPDATE "portfolio_snapshots" SET "source" = 'manual' WHERE "id" IN (
  SELECT "id" FROM (
    SELECT "id", row_number() OVER (PARTITION BY ("captured_at" at time zone 'UTC')::date ORDER BY "captured_at", "id") AS n
    FROM "portfolio_snapshots" WHERE "source" = 'auto'
  ) ranked WHERE n > 1
);--> statement-breakpoint
CREATE UNIQUE INDEX "investment_snapshots_auto_day_uq" ON "investment_snapshots" USING btree ((("captured_at" at time zone 'UTC')::date)) WHERE source = 'auto';--> statement-breakpoint
CREATE UNIQUE INDEX "portfolio_snapshots_auto_day_uq" ON "portfolio_snapshots" USING btree ((("captured_at" at time zone 'UTC')::date)) WHERE source = 'auto';
