-- npm packages built before this release imported dependency modules by relative paths that don't exist inside the
-- package (../../common/...); buf.build's import them from the dependency's own package. Rebuild every commit's packages:
-- generated rows and files are replaced in place; copies from buf.build are never touched.
INSERT INTO jobs (kind, payload) SELECT 'sdk_build', jsonb_build_object('commit_id', id) FROM commits;
