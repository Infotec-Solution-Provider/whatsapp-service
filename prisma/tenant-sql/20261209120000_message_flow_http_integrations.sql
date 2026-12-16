CREATE TABLE IF NOT EXISTS wpp_runtime_message_flow_http_integrations (
    id INTEGER NOT NULL AUTO_INCREMENT,
    instance VARCHAR(191) NOT NULL,
    name VARCHAR(191) NOT NULL,
    url VARCHAR(2048) NOT NULL,
    method VARCHAR(4) NOT NULL,
    parameters JSON NOT NULL,
    auth_mode VARCHAR(8) NOT NULL,
    credential TEXT NULL,
    enabled BOOLEAN NOT NULL DEFAULT true,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) NOT NULL,
    PRIMARY KEY (id),
    INDEX message_flow_http_integrations_instance_idx (instance)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
