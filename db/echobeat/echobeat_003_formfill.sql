-- EchoBeat: Duda website form submissions ("form fills"). Applied by
-- deploy/echobeat's `echobeat-migrate` job after echobeat_002_forward.sql.
-- Nothing here refers to the SMS tables: form fills have their own table.
--
-- echo_service writes only through procedures (it holds EXECUTE on echo_db);
-- echo_web and echo_service read this table with their SELECT grant.

-- One row per Duda submission, with the payload exactly as Duda posted it.
--   sStatus  new        stored, not handled yet (or waiting: site number
--                       lookup or spam check failed and will be tried again)
--            unmatched  the site's contact number is not on the client list
--            empty      no name, phone, email or message to send
--            spam       the spam check said spam: never texted
--            skipped    older than the window, or arrived while Off
--            sending    claimed, the send is in progress (or the process
--                       stopped mid-send: left for a person to retry)
--            sent       the carrier accepted it
--            retry      not sent; the next sweep tries again
--            failed     not sent, or unknown; waits for Retry in /admin
--            dry-run    would have been sent; dry-run mode sends nothing
--   sSpam    clean | spam | unjudged (gave up after errors) | no-text | off
CREATE TABLE IF NOT EXISTS echobeat_tbl_FormFill (
  iFormFillId BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  sDedupeKey CHAR(64) CHARACTER SET ascii NOT NULL,
  sSiteName VARCHAR(64) NOT NULL,
  sDomain VARCHAR(255) NULL,
  dtSubmitted DATETIME(3) NULL,
  dtReceived DATETIME(3) NOT NULL,
  sPayload MEDIUMTEXT NOT NULL,
  sSitePhone VARCHAR(32) NULL,
  iBusinessNumber BIGINT NULL,
  iForwardToNumber BIGINT NULL,
  sSpam VARCHAR(16) NULL,
  iSpamAttempts INT NOT NULL DEFAULT 0,
  sStatus VARCHAR(16) NOT NULL DEFAULT 'new',
  sProviderId VARCHAR(64) NULL,
  sDetail VARCHAR(255) NULL,
  iAttempts INT NOT NULL DEFAULT 0,
  dtUpdated DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_formfill_dedupe (sDedupeKey),
  INDEX idx_formfill_status (sStatus, dtReceived),
  INDEX idx_formfill_received (dtReceived)
) ENGINE=InnoDB;

DELIMITER $$

-- Store one submission. A Duda redelivery has the same key and is ignored.
DROP PROCEDURE IF EXISTS echobeat_usp_FormFill_INS$$
CREATE PROCEDURE echobeat_usp_FormFill_INS(
  IN p_sDedupeKey CHAR(64),
  IN p_sSiteName VARCHAR(64),
  IN p_sDomain VARCHAR(255),
  IN p_dtSubmitted DATETIME(3),
  IN p_sPayload MEDIUMTEXT
)
BEGIN
  INSERT IGNORE INTO echobeat_tbl_FormFill (sDedupeKey, sSiteName, sDomain, dtSubmitted, dtReceived, sPayload)
  VALUES (p_sDedupeKey, p_sSiteName, p_sDomain, p_dtSubmitted, UTC_TIMESTAMP(3), p_sPayload);
  SELECT ROW_COUNT() AS inserted;
END$$

-- Record what was learned or decided. A NULL argument leaves that column as it is.
DROP PROCEDURE IF EXISTS echobeat_usp_FormFill_SET$$
CREATE PROCEDURE echobeat_usp_FormFill_SET(
  IN p_iFormFillId BIGINT,
  IN p_sStatus VARCHAR(16),
  IN p_sSitePhone VARCHAR(32),
  IN p_iBusinessNumber BIGINT,
  IN p_iForwardToNumber BIGINT,
  IN p_sSpam VARCHAR(16),
  IN p_iSpamAttempts INT,
  IN p_sProviderId VARCHAR(64),
  IN p_sDetail VARCHAR(255)
)
BEGIN
  UPDATE echobeat_tbl_FormFill
     SET sStatus = COALESCE(p_sStatus, sStatus),
         sSitePhone = COALESCE(p_sSitePhone, sSitePhone),
         iBusinessNumber = COALESCE(p_iBusinessNumber, iBusinessNumber),
         iForwardToNumber = COALESCE(p_iForwardToNumber, iForwardToNumber),
         sSpam = COALESCE(p_sSpam, sSpam),
         iSpamAttempts = COALESCE(p_iSpamAttempts, iSpamAttempts),
         sProviderId = COALESCE(p_sProviderId, sProviderId),
         sDetail = LEFT(p_sDetail, 255)
   WHERE iFormFillId = p_iFormFillId;
END$$

-- Take a submission for sending. Returns claimed = 1 only to the one caller
-- that moved it out of `new` or `retry`, so it is never texted twice.
DROP PROCEDURE IF EXISTS echobeat_usp_FormFill_CLAIM$$
CREATE PROCEDURE echobeat_usp_FormFill_CLAIM(
  IN p_iFormFillId BIGINT,
  IN p_sStatus VARCHAR(16)
)
BEGIN
  UPDATE echobeat_tbl_FormFill
     SET sStatus = p_sStatus, sProviderId = NULL, sDetail = NULL, iAttempts = iAttempts + 1
   WHERE iFormFillId = p_iFormFillId AND sStatus IN ('new', 'retry');
  SELECT ROW_COUNT() AS claimed;
END$$

-- Retry from /admin: a text that was not (or may not have been) sent goes
-- back to `retry`, and the next sweep sends it.
DROP PROCEDURE IF EXISTS echobeat_usp_FormFill_RETRY$$
CREATE PROCEDURE echobeat_usp_FormFill_RETRY(
  IN p_iFormFillId BIGINT
)
BEGIN
  UPDATE echobeat_tbl_FormFill
     SET sStatus = 'retry', sDetail = 'retry requested in /admin'
   WHERE iFormFillId = p_iFormFillId AND sStatus IN ('failed', 'sending', 'retry');
  SELECT ROW_COUNT() AS updated;
END$$

DELIMITER ;
