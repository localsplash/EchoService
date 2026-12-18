-- EchoBeat: spam check. Applied by deploy/echobeat's `echobeat-migrate` job
-- with AidaPlatformDB's migrate.sh, after echo_db's own migrations; recorded in
-- the same echo_tbl_SchemaMigration ledger under this file name.
--
-- echo_service writes only through procedures (it holds EXECUTE on echo_db);
-- echo_web and echo_service read these tables with their SELECT grant.

-- One row per (client number, sender number) that has been decided.
--   bSpam = 1  flagged: every message from this sender is spam, and its
--              content is never sent for checking again.
--   bSpam = 0  a person said "not spam": never checked again either.
-- The model only ever inserts; it never overrides a person's decision.
CREATE TABLE IF NOT EXISTS echobeat_tbl_SpamNumber (
  iBusinessNumber BIGINT NOT NULL,
  iCustomerNumber BIGINT NOT NULL,
  bSpam TINYINT(1) NOT NULL,
  sSource VARCHAR(16) NOT NULL,          -- model | manual
  iMessageId BIGINT NULL,                -- the message that decided it, if any
  dtCreated DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  dtUpdated DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (iBusinessNumber, iCustomerNumber)
) ENGINE=InnoDB;

-- One row per inbound message once it has been through the spam check.
--   tiVerdict 1 spam, 0 not spam, NULL gave up after repeated errors
--   (treated as not spam).
CREATE TABLE IF NOT EXISTS echobeat_tbl_SpamCheck (
  iMessageId BIGINT NOT NULL PRIMARY KEY,
  tiVerdict TINYINT NULL,
  sSource VARCHAR(16) NOT NULL,          -- model | number | rule | error
  sDetail VARCHAR(255) NULL,
  dtChecked DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_checked (dtChecked),
  CONSTRAINT fk_spamcheck_message FOREIGN KEY (iMessageId)
    REFERENCES sms_tbl_Message(iMessageId) ON DELETE CASCADE
) ENGINE=InnoDB;

-- EchoBeat settings edited from /admin (spam check on/off, model, API key).
CREATE TABLE IF NOT EXISTS echobeat_tbl_Setting (
  sKey VARCHAR(64) NOT NULL PRIMARY KEY,
  sValue TEXT NOT NULL,
  dtUpdated DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB;

DELIMITER $$

DROP PROCEDURE IF EXISTS echobeat_usp_SpamCheck_SET$$
CREATE PROCEDURE echobeat_usp_SpamCheck_SET(
  IN p_iMessageId BIGINT,
  IN p_tiVerdict TINYINT,
  IN p_sSource VARCHAR(16),
  IN p_sDetail VARCHAR(255)
)
BEGIN
  INSERT INTO echobeat_tbl_SpamCheck (iMessageId, tiVerdict, sSource, sDetail)
  VALUES (p_iMessageId, p_tiVerdict, p_sSource, LEFT(p_sDetail, 255))
  ON DUPLICATE KEY UPDATE
    tiVerdict = VALUES(tiVerdict),
    sSource = VALUES(sSource),
    sDetail = VALUES(sDetail),
    dtChecked = CURRENT_TIMESTAMP(3);
END$$

-- p_sSource 'model': insert only, never overwriting an existing decision.
-- p_sSource 'manual': set (p_bSpam 0 or 1) or, with p_bSpam NULL, forget the
-- number so its next message is checked afresh.
DROP PROCEDURE IF EXISTS echobeat_usp_SpamNumber_SET$$
CREATE PROCEDURE echobeat_usp_SpamNumber_SET(
  IN p_iBusinessNumber BIGINT,
  IN p_iCustomerNumber BIGINT,
  IN p_bSpam TINYINT,
  IN p_sSource VARCHAR(16),
  IN p_iMessageId BIGINT
)
BEGIN
  IF p_sSource = 'model' THEN
    INSERT IGNORE INTO echobeat_tbl_SpamNumber (iBusinessNumber, iCustomerNumber, bSpam, sSource, iMessageId)
    VALUES (p_iBusinessNumber, p_iCustomerNumber, p_bSpam, 'model', p_iMessageId);
  ELSEIF p_bSpam IS NULL THEN
    DELETE FROM echobeat_tbl_SpamNumber
     WHERE iBusinessNumber = p_iBusinessNumber AND iCustomerNumber = p_iCustomerNumber;
  ELSE
    INSERT INTO echobeat_tbl_SpamNumber (iBusinessNumber, iCustomerNumber, bSpam, sSource, iMessageId)
    VALUES (p_iBusinessNumber, p_iCustomerNumber, p_bSpam, p_sSource, p_iMessageId)
    ON DUPLICATE KEY UPDATE bSpam = VALUES(bSpam), sSource = VALUES(sSource), iMessageId = VALUES(iMessageId);
  END IF;
  SELECT bSpam, sSource FROM echobeat_tbl_SpamNumber
   WHERE iBusinessNumber = p_iBusinessNumber AND iCustomerNumber = p_iCustomerNumber;
END$$

-- A NULL value removes the setting.
DROP PROCEDURE IF EXISTS echobeat_usp_Setting_SET$$
CREATE PROCEDURE echobeat_usp_Setting_SET(
  IN p_sKey VARCHAR(64),
  IN p_sValue TEXT
)
BEGIN
  IF p_sValue IS NULL THEN
    DELETE FROM echobeat_tbl_Setting WHERE sKey = p_sKey;
  ELSE
    INSERT INTO echobeat_tbl_Setting (sKey, sValue) VALUES (p_sKey, p_sValue)
    ON DUPLICATE KEY UPDATE sValue = VALUES(sValue);
  END IF;
END$$

DELIMITER ;
