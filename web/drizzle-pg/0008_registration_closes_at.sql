-- contract: listings_contest_columns and listing_versions_contest_columns also cover the new registration_closes_at, which no image before this one writes
ALTER TABLE "listing_versions" DROP CONSTRAINT "listing_versions_contest_columns";--> statement-breakpoint
ALTER TABLE "listings" DROP CONSTRAINT "listings_contest_columns";--> statement-breakpoint
ALTER TABLE "listing_versions" ADD COLUMN "registration_closes_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "listings" ADD COLUMN "registration_closes_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "listing_versions" ADD CONSTRAINT "listing_versions_contest_columns" CHECK ("listing_versions"."opportunity_type" = 'contest' or ("listing_versions"."registration_deadline" is null and "listing_versions"."registration_closes_at" is null and "listing_versions"."prize_text" is null
    and "listing_versions"."online" is null and "listing_versions"."invite_only" is null and "listing_versions"."hackathon" is null));--> statement-breakpoint
ALTER TABLE "listings" ADD CONSTRAINT "listings_contest_columns" CHECK ("listings"."opportunity_type" = 'contest' or ("listings"."registration_deadline" is null and "listings"."registration_closes_at" is null and "listings"."prize_text" is null
    and "listings"."online" is null and "listings"."invite_only" is null and "listings"."hackathon" is null));