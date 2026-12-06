CREATE TABLE "points" (
	"id" serial PRIMARY KEY NOT NULL,
	"driver_id" integer NOT NULL,
	"delta" integer NOT NULL,
	"reason" text NOT NULL,
	"shift_id" integer,
	"actor_driver_id" integer,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "regular_shifts" (
	"id" serial PRIMARY KEY NOT NULL,
	"driver_id" integer NOT NULL,
	"weekday" smallint NOT NULL,
	"shift_type" "shift_type" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "regular_shifts_driver_day_type_uq" UNIQUE("driver_id","weekday","shift_type"),
	CONSTRAINT "regular_shifts_weekday_ck" CHECK ("regular_shifts"."weekday" between 1 and 7)
);
--> statement-breakpoint
ALTER TABLE "points" ADD CONSTRAINT "points_driver_id_drivers_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."drivers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "points" ADD CONSTRAINT "points_shift_id_shifts_id_fk" FOREIGN KEY ("shift_id") REFERENCES "public"."shifts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "points" ADD CONSTRAINT "points_actor_driver_id_drivers_id_fk" FOREIGN KEY ("actor_driver_id") REFERENCES "public"."drivers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "regular_shifts" ADD CONSTRAINT "regular_shifts_driver_id_drivers_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."drivers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "points_driver_idx" ON "points" USING btree ("driver_id");--> statement-breakpoint
CREATE INDEX "points_shift_idx" ON "points" USING btree ("shift_id");