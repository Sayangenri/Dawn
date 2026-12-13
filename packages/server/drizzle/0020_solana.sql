ALTER TABLE "perp_positions" ALTER COLUMN "pair_index" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "reputation_scores" ALTER COLUMN "attest_chain" SET DEFAULT 'solana';--> statement-breakpoint
ALTER TABLE "theses" ALTER COLUMN "anchor_chain" SET DEFAULT 'solana';--> statement-breakpoint
ALTER TABLE "thesis_position_events" ALTER COLUMN "anchor_chain" SET DEFAULT 'solana';--> statement-breakpoint
ALTER TABLE "perp_positions" ADD COLUMN "base_qty" numeric(38, 18);--> statement-breakpoint
-- Dawn Markets writes proofs as SPL Memos on Solana. A database carried over from an EVM deployment has scores attested
-- elsewhere; clearing what was last written makes the worker write each one again on Solana. Theses and position
-- events keep their old anchors and chain, which still verify where they were written.
UPDATE "reputation_scores" SET "attested_score" = NULL, "attested_closed" = NULL, "attest_attempts" = 0 WHERE "attest_chain" <> 'solana';
