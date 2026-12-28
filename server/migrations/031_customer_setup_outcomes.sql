BEGIN;
-- Diagnostic evidence only. Existing setup identity, consent, submission markers,
-- native IDs, financial gates and historical uncertainty remain unchanged.
CREATE TABLE IF NOT EXISTS mulch_customer_setup_outcomes (
  setup_id uuid PRIMARY KEY REFERENCES mulch_customer_setup_intents(id) ON DELETE RESTRICT,
  outcome text NOT NULL CHECK (octet_length(outcome) BETWEEN 2 AND 2048),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE OR REPLACE FUNCTION mulch_customer_setup_outcome_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Customer setup outcome evidence cannot be changed or deleted';
END $$;
DROP TRIGGER IF EXISTS mulch_customer_setup_outcome_immutable ON mulch_customer_setup_outcomes;
CREATE TRIGGER mulch_customer_setup_outcome_immutable BEFORE UPDATE OR DELETE ON mulch_customer_setup_outcomes
  FOR EACH ROW EXECUTE FUNCTION mulch_customer_setup_outcome_immutable();
INSERT INTO mulch_schema_migrations(version) VALUES(31) ON CONFLICT DO NOTHING;
COMMIT;
