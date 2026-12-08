-- A registry that has held a module is never new again, even after its last module and old audit events are removed.
-- NULL is new; 0 = deferred (still new, but suspended), 1 = previously used, 2 = seeded.
ALTER TABLE orgs ADD COLUMN hello_seed_state smallint CHECK (hello_seed_state IN (0, 1, 2));
UPDATE orgs o SET hello_seed_state = 1
 WHERE EXISTS (SELECT 1 FROM modules m WHERE m.org_id = o.id)
    OR EXISTS (SELECT 1 FROM audit_events a WHERE a.org_id = o.id AND a.action = 'module.created');
