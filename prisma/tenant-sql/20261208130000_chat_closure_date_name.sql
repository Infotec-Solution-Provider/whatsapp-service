-- The administrative route may already have prepared this nullable column.
SET @closure_date_table = (
  SELECT ENGINE
  FROM information_schema.TABLES
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'wpp_runtime_chat_auto_finish_closed_dates'
    AND TABLE_TYPE = 'BASE TABLE'
);
SET @closure_name_column = (
  SELECT CONCAT(COLUMN_TYPE, ':', IS_NULLABLE, ':', CHARACTER_SET_NAME)
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'wpp_runtime_chat_auto_finish_closed_dates'
    AND COLUMN_NAME = 'name'
);
SET @closure_name_ddl = CASE
  WHEN LOWER(DATABASE()) = 'crm-sgr-infotec-prod' OR COALESCE(@closure_date_table, '') <> 'InnoDB' THEN NULL
  WHEN @closure_name_column IS NULL THEN
    'ALTER TABLE wpp_runtime_chat_auto_finish_closed_dates ADD COLUMN name VARCHAR(60) CHARACTER SET latin1 NULL'
  WHEN @closure_name_column = 'varchar(60):YES:latin1' THEN 'DO 0'
  ELSE NULL
END;
PREPARE append_closure_date_name FROM @closure_name_ddl;
EXECUTE append_closure_date_name;
DEALLOCATE PREPARE append_closure_date_name;
