CREATE INDEX "events_actor_idx" ON "events" USING btree ("actor_driver_id");--> statement-breakpoint
CREATE INDEX "offers_shift_idx" ON "offers" USING btree ("shift_id");