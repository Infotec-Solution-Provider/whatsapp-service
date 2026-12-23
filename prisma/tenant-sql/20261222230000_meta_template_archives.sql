CREATE TABLE IF NOT EXISTS `wpp_runtime_meta_template_archives` (
	`instance` VARCHAR(191) NOT NULL,
	`account_id` VARCHAR(32) NOT NULL,
	`template_id` VARCHAR(32) NOT NULL,
	`scope` VARCHAR(8) NOT NULL,
	`template_name` VARCHAR(512) NOT NULL,
	`language` VARCHAR(32) NOT NULL,
	`archived_at` DATETIME(3) NOT NULL,
	`archived_by` INT NOT NULL,
	PRIMARY KEY (`instance`, `account_id`, `template_id`, `scope`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
