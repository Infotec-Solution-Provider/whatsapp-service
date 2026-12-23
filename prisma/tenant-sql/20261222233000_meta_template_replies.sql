CREATE TABLE IF NOT EXISTS `wpp_runtime_meta_template_reply_rules` (
  instance VARCHAR(191) NOT NULL,
  client_id INT NOT NULL,
  account_id VARCHAR(32) NOT NULL,
  template_id VARCHAR(32) NOT NULL,
  config JSON NOT NULL,
  updated_by INT NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  PRIMARY KEY (instance, client_id, account_id, template_id)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `wpp_runtime_meta_template_deliveries` (
  message_id INT NOT NULL PRIMARY KEY,
  instance VARCHAR(191) NOT NULL,
  client_id INT NOT NULL,
  contact_id INT NOT NULL,
  sector_id INT NOT NULL,
  user_id INT NULL,
  token CHAR(32) NOT NULL UNIQUE,
  snapshot JSON NOT NULL,
  waiting BOOLEAN NOT NULL,
  accepted_at DATETIME(3) NOT NULL,
  responded_at DATETIME(3) NULL,
  INDEX meta_template_pending (instance, client_id, contact_id, waiting, responded_at, accepted_at)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `wpp_runtime_meta_template_replies` (
  incoming_id INT NOT NULL PRIMARY KEY,
  message_id INT NOT NULL,
  instance VARCHAR(191) NOT NULL,
  client_id INT NOT NULL,
  target JSON NOT NULL,
  button_index INT NULL,
  INDEX meta_template_original (message_id)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
