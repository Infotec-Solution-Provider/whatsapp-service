CREATE TABLE IF NOT EXISTS wpp_runtime_physical_session_transitions (
  scope_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  changed_ms BIGINT NOT NULL,
  state VARCHAR(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  observed_ms BIGINT NOT NULL,
  connected_ms BIGINT NULL,
  PRIMARY KEY (scope_hash, changed_ms, state),
  INDEX physical_session_observation (scope_hash, observed_ms),
  INDEX physical_session_retention (observed_ms)
) ENGINE=InnoDB;
