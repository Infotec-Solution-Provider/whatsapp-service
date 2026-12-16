-- The associated domain operation may have side effects after its own transaction.
-- Leaving an unresolved claim in place prevents automatic duplications.
CREATE TABLE IF NOT EXISTS supervisor_assistant_receipts (
  instance VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  operation_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  actor_id INT NOT NULL,
  claim_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  request_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  revision_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  active_key CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  status ENUM('EXECUTING','EXECUTED','UNKNOWN') NOT NULL,
  result_json TEXT NULL,
  started_at DATETIME NOT NULL,
  completed_at DATETIME NULL,
  PRIMARY KEY (instance, operation_id),
  UNIQUE KEY supervisor_assistant_receipt_revision_key (instance, actor_id, revision_hash),
  UNIQUE KEY supervisor_assistant_receipt_active_key (instance, actor_id, active_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
