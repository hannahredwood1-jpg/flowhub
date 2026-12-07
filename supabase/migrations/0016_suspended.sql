-- Suspend list: a suspended person is turned away from FLOWHUB whatever their Discord roles are.
-- The server connects as the flowhub_app role, so a new table needs BOTH a grant and a policy for that role (RLS is on).
CREATE TABLE IF NOT EXISTS "Suspended" (
  "userId" text PRIMARY KEY REFERENCES "User"(id) ON DELETE CASCADE,
  reason text,
  "suspendedBy" text,
  "createdAt" timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE "Suspended" ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON "Suspended" TO flowhub_app;
DROP POLICY IF EXISTS flowhub_app_all ON "Suspended";
CREATE POLICY flowhub_app_all ON "Suspended" FOR ALL TO flowhub_app USING (true) WITH CHECK (true);
