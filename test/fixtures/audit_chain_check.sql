-- Verification harness for 004_audit_chain.sql. Run after 003 + 004.
\set ON_ERROR_STOP on

INSERT INTO audit_events (audit_id, entity_id, actor, action, outcome, detail, timestamp, prev_hash, row_hash, seq)
SELECT 'a1','e1','op','deposit','recorded','first','2026-01-01T00:00:00.000Z','',
       encode(digest(convert_to('' || 'a1' || 'e1' || 'op' || 'deposit' || 'recorded' || 'first' || '2026-01-01T00:00:00.000Z','UTF8'),'sha256'),'hex'), 1;

INSERT INTO audit_events (audit_id, entity_id, actor, action, outcome, detail, timestamp, prev_hash, row_hash, seq)
SELECT 'a2','e1','op','payment','allowed','second','2026-01-01T00:00:01.000Z', (SELECT row_hash FROM audit_events WHERE seq=1),
       encode(digest(convert_to((SELECT row_hash FROM audit_events WHERE seq=1) || 'a2' || 'e1' || 'op' || 'payment' || 'allowed' || 'second' || '2026-01-01T00:00:01.000Z','UTF8'),'sha256'),'hex'), 2;

INSERT INTO audit_events (audit_id, entity_id, actor, action, outcome, detail, timestamp, prev_hash, row_hash, seq)
SELECT 'a3','e1','op','payment','allowed','third','2026-01-01T00:00:02.000Z', (SELECT row_hash FROM audit_events WHERE seq=2),
       encode(digest(convert_to((SELECT row_hash FROM audit_events WHERE seq=2) || 'a3' || 'e1' || 'op' || 'payment' || 'allowed' || 'third' || '2026-01-01T00:00:02.000Z','UTF8'),'sha256'),'hex'), 3;

\echo '--- 1. honest chain must verify ---'
SELECT bool_and(hash_valid) AS all_valid FROM audit_chain_integrity;

\echo '--- 2. editing one row detail must break it (old view passed this) ---'
UPDATE audit_events SET detail = 'tampered' WHERE seq = 2;
SELECT audit_id, link_valid, content_valid, hash_valid FROM audit_chain_integrity ORDER BY seq;
SELECT bool_and(hash_valid) AS all_valid_after_edit FROM audit_chain_integrity;

\echo '--- 3. restoring the row must bring it back ---'
UPDATE audit_events SET detail = 'second' WHERE seq = 2;
SELECT bool_and(hash_valid) AS all_valid_restored FROM audit_chain_integrity;

\echo '--- 4. deleting the genesis row must be detected ---'
DELETE FROM audit_events WHERE seq = 1;
SELECT audit_id, link_valid, content_valid, hash_valid FROM audit_chain_integrity ORDER BY seq;

\echo '--- 5. duplicate seq must be refused ---'
INSERT INTO audit_events (audit_id, entity_id, actor, action, outcome, detail, timestamp, prev_hash, row_hash, seq)
VALUES ('a9','e1','op','x','recorded','dupe','2026-01-01T00:00:09.000Z','', 'deadbeef', 3);
