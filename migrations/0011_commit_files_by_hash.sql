-- A push stores only the files no commit names yet (registry/blobs.ts putBlobs), looked up by hash.
CREATE INDEX commit_files_sha256 ON commit_files (sha256);
