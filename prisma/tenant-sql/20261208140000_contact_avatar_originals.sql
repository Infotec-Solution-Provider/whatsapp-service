SET @avatar_original_ddl = IF(EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'wpp_runtime_contact_avatars' AND COLUMN_NAME = 'original_key'),
    'DO 0',
    'ALTER TABLE wpp_runtime_contact_avatars ADD COLUMN original_key CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL');
PREPARE add_avatar_original FROM @avatar_original_ddl;
EXECUTE add_avatar_original;
DEALLOCATE PREPARE add_avatar_original;
