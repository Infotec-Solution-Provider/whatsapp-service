CREATE TABLE IF NOT EXISTS wpp_runtime_contact_avatars (
    instance VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    client_id INT UNSIGNED NOT NULL,
    session_key CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    jid VARCHAR(96) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    contact_id INT UNSIGNED NOT NULL,
    pending TINYINT UNSIGNED NOT NULL DEFAULT 0,
    attempts TINYINT UNSIGNED NOT NULL DEFAULT 0,
    refresh_at DATETIME(3) NOT NULL,
    hard_expires_at DATETIME(3) NULL,
    updated_at DATETIME(3) NOT NULL,
    image_version CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
    image_bytes MEDIUMBLOB NULL,
    PRIMARY KEY (instance, client_id, session_key, jid),
    KEY contact_avatars_due (instance, pending, refresh_at, client_id),
    KEY contact_avatars_session_due (instance, client_id, pending, refresh_at),
    KEY contact_avatars_expiration (instance, hard_expires_at),
    KEY contact_avatars_retention (instance, updated_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS wpp_runtime_contact_avatar_sessions (
    instance VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    client_id INT UNSIGNED NOT NULL,
    next_request_at DATETIME(3) NOT NULL,
    lease_until DATETIME(3) NULL,
    lease_token CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
    PRIMARY KEY (instance, client_id)
) ENGINE=InnoDB;
