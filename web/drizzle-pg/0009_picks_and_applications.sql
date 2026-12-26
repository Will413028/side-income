-- The foreign key is written inside CREATE TABLE: the table is new, so it cannot break the previous image,
-- and deploy/check-migrations.mjs refuses a separate ADD CONSTRAINT.
CREATE TABLE "listing_applications" (
	"listing_id" integer PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"applied_on" date NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"revision" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "listing_applications_status" CHECK ("listing_applications"."status" in ('applied', 'interviewing', 'closed')),
	CONSTRAINT "listing_applications_note" CHECK (char_length("listing_applications"."note") <= 500),
	CONSTRAINT "listing_applications_revision" CHECK ("listing_applications"."revision" > 0),
	CONSTRAINT "listing_applications_listing_id_listings_id_fk" FOREIGN KEY ("listing_id") REFERENCES "public"."listings"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
ALTER TABLE "listing_feedback" ADD COLUMN "skip_reason" text;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "min_hourly_usd" integer;
