CREATE TABLE IF NOT EXISTS wpp_runtime_chat_call_recordings (
    instance VARCHAR(191) NOT NULL,
    chat_id INTEGER NOT NULL,
    call_id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    client_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    owner_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    direction VARCHAR(8) NOT NULL,
    video BOOLEAN NOT NULL,
    started_at DATETIME(3) NOT NULL,
    connected_at DATETIME(3) NULL,
    ended_at DATETIME(3) NULL,
    has_recording BOOLEAN NOT NULL DEFAULT false,
    PRIMARY KEY (instance, chat_id, call_id),
    UNIQUE INDEX chat_call_provider_scope_uq (instance, client_id, call_id),
    INDEX chat_call_timeline_idx (instance, chat_id, started_at, call_id)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
