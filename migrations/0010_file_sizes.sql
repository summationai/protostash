-- Each file's size, so storage use is measured rather than guessed.
ALTER TABLE commit_files ADD COLUMN size int CHECK (size >= 0);
