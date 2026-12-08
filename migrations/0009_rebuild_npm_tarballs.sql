-- npm tarballs built before this release had empty devmajor/devminor tar fields, and yarn's extractor stops at such a
-- header, installing only package.json. Rebuild every commit's packages; generated rows are replaced in place.
INSERT INTO jobs (kind, payload) SELECT 'sdk_build', jsonb_build_object('commit_id', id) FROM commits;
