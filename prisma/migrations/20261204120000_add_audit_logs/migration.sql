CREATE TABLE IF NOT EXISTS "audit_logs" (
  "id" BIGSERIAL NOT NULL,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "actor_user_id" TEXT,
  "actor_email" TEXT,
  "action" TEXT NOT NULL,
  "target_type" TEXT,
  "target_id" TEXT,
  "ip" TEXT,
  "metadata" JSONB,
  CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "audit_logs_created_at_idx"
  ON "audit_logs" ("created_at" DESC);

CREATE INDEX IF NOT EXISTS "audit_logs_actor_idx"
  ON "audit_logs" ("actor_user_id", "created_at" DESC);
