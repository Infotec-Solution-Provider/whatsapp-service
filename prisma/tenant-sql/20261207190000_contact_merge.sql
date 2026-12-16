CREATE TABLE IF NOT EXISTS `wpp_runtime_contact_identity_locks` (
    `instance` VARCHAR(191) NOT NULL,
    `key_hash` CHAR(64) NOT NULL,
    PRIMARY KEY (`instance`, `key_hash`)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `wpp_runtime_contact_merge_receipts` (
    `id` CHAR(36) NOT NULL,
    `instance` VARCHAR(191) NOT NULL,
    `source_contact_id` INT NOT NULL,
    `target_contact_id` INT NOT NULL,
    `source_phone` VARCHAR(191) NULL,
    `source_whatsapp_id` VARCHAR(191) NULL,
    `actor_id` INT NOT NULL,
    `fingerprint` CHAR(64) NOT NULL,
    `reason` VARCHAR(500) NOT NULL,
    `snapshot` LONGTEXT NOT NULL,
    `chat_count` INT NOT NULL,
    `message_count` INT NOT NULL,
    `mirror_status` VARCHAR(16) NOT NULL,
    `mirror_attempts` INT NOT NULL DEFAULT 0,
    `next_attempt_at` DATETIME NOT NULL,
    `created_at` DATETIME NOT NULL,
    PRIMARY KEY (`id`),
    UNIQUE KEY `contact_merge_source` (`instance`, `source_contact_id`),
    KEY `contact_merge_target` (`instance`, `target_contact_id`),
    KEY `contact_merge_phone` (`instance`, `source_phone`),
    KEY `contact_merge_whatsapp` (`instance`, `source_whatsapp_id`),
    KEY `contact_merge_mirror` (`mirror_status`, `next_attempt_at`)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
