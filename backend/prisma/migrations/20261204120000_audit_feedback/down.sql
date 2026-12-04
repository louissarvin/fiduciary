-- Reverts 20261204120000_audit_feedback. Export replies first (bun scripts/validation-log.ts): this removes them.
DROP TABLE IF EXISTS "AuditFeedback";
