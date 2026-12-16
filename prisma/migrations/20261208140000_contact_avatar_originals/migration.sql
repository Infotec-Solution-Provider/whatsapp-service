ALTER TABLE contact_avatars
    ADD COLUMN original_key CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL;
