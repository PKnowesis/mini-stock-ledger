-- Rule 1: the ledger is append-only. The database itself refuses UPDATE, DELETE and TRUNCATE,
-- so even a bug (or a person with a SQL console) cannot rewrite history by accident.
CREATE FUNCTION stock_ledger_reject_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'stock_ledger is append-only (% not allowed)', TG_OP;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER stock_ledger_no_update_delete
  BEFORE UPDATE OR DELETE ON stock_ledger
  FOR EACH ROW EXECUTE FUNCTION stock_ledger_reject_change();
--> statement-breakpoint
CREATE TRIGGER stock_ledger_no_truncate
  BEFORE TRUNCATE ON stock_ledger
  FOR EACH STATEMENT EXECUTE FUNCTION stock_ledger_reject_change();
