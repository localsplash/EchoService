-- EchoBeat: VibeSite website form submissions. Applied by deploy/echobeat's
-- `echobeat-migrate` job after echobeat_003_formfill.sql.
--
-- Its own table and procedures: nothing here refers to Duda's form fills
-- (echobeat_tbl_FormFill) or the SMS tables, so a version of EchoService from
-- before this file runs unchanged beside it. To roll back, leave this in place.

-- One row per submission from vibesite-lead-submit. sStatus and sSpam have the
-- meanings listed in echobeat_003_formfill.sql.
--   sEventId          the lead service's id for the submission, the same on every retry
--   sDedupeKey        SHA-256 of `vibesite|<sEventId>`
--   iTrackingNumber   the payload's ct_number, 10 digits
--   iBusinessNumber   the client-list row it matched (NULL until it does)
--   iForwardToNumber  that row's forward_to_number: only ever from the client list
--   bOutcomeUnknown   1 when a `failed` send may have gone out: only these can be retried by hand
CREATE TABLE IF NOT EXISTS echobeat_tbl_VibeSiteFormFill (
  iFormFillId BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  sDedupeKey CHAR(64) CHARACTER SET ascii NOT NULL,
  sEventId VARCHAR(64) CHARACTER SET ascii NOT NULL,
  sHostname VARCHAR(253) NOT NULL,
  iProfileId BIGINT NOT NULL,
  iTrackingNumber BIGINT NOT NULL,
  dtSubmitted DATETIME(3) NOT NULL,
  dtReceived DATETIME(3) NOT NULL,
  sPayload MEDIUMTEXT NOT NULL,
  iBusinessNumber BIGINT NULL,
  iForwardToNumber BIGINT NULL,
  sSpam VARCHAR(16) NULL,
  iSpamAttempts INT NOT NULL DEFAULT 0,
  sStatus VARCHAR(16) NOT NULL DEFAULT 'new',
  bOutcomeUnknown TINYINT(1) NOT NULL DEFAULT 0,
  sProviderId VARCHAR(64) NULL,
  sDetail VARCHAR(255) NULL,
  iAttempts INT NOT NULL DEFAULT 0,
  dtUpdated DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_vibesiteformfill_dedupe (sDedupeKey),
  INDEX idx_vibesiteformfill_status (sStatus, dtReceived),
  INDEX idx_vibesiteformfill_received (dtReceived)
) ENGINE=InnoDB;

DELIMITER $$

-- Store one submission. The same event again has the same key and is ignored.
-- Not INSERT IGNORE: that would also hide a value that does not fit.
DROP PROCEDURE IF EXISTS echobeat_usp_VibeSiteFormFill_INS$$
CREATE PROCEDURE echobeat_usp_VibeSiteFormFill_INS(
  IN p_sDedupeKey CHAR(64),
  IN p_sEventId VARCHAR(64),
  IN p_sHostname VARCHAR(253),
  IN p_iProfileId BIGINT,
  IN p_iTrackingNumber BIGINT,
  IN p_dtSubmitted DATETIME(3),
  IN p_sPayload MEDIUMTEXT
)
BEGIN
  DECLARE v_inserted INT DEFAULT 1;
  DECLARE CONTINUE HANDLER FOR 1062 SET v_inserted = 0;
  INSERT INTO echobeat_tbl_VibeSiteFormFill
    (sDedupeKey, sEventId, sHostname, iProfileId, iTrackingNumber, dtSubmitted, dtReceived, sPayload)
  VALUES
    (p_sDedupeKey, p_sEventId, p_sHostname, p_iProfileId, p_iTrackingNumber, p_dtSubmitted, UTC_TIMESTAMP(3), p_sPayload);
  SELECT v_inserted AS inserted;
END$$

-- Record what was learned or decided. A NULL argument leaves that column as it is.
DROP PROCEDURE IF EXISTS echobeat_usp_VibeSiteFormFill_SET$$
CREATE PROCEDURE echobeat_usp_VibeSiteFormFill_SET(
  IN p_iFormFillId BIGINT,
  IN p_sStatus VARCHAR(16),
  IN p_iBusinessNumber BIGINT,
  IN p_iForwardToNumber BIGINT,
  IN p_sSpam VARCHAR(16),
  IN p_iSpamAttempts INT,
  IN p_sProviderId VARCHAR(64),
  IN p_sDetail VARCHAR(255),
  IN p_bOutcomeUnknown TINYINT
)
BEGIN
  UPDATE echobeat_tbl_VibeSiteFormFill
     SET sStatus = COALESCE(p_sStatus, sStatus),
         iBusinessNumber = COALESCE(p_iBusinessNumber, iBusinessNumber),
         iForwardToNumber = COALESCE(p_iForwardToNumber, iForwardToNumber),
         sSpam = COALESCE(p_sSpam, sSpam),
         iSpamAttempts = COALESCE(p_iSpamAttempts, iSpamAttempts),
         sProviderId = COALESCE(p_sProviderId, sProviderId),
         sDetail = LEFT(p_sDetail, 255),
         bOutcomeUnknown = COALESCE(p_bOutcomeUnknown, bOutcomeUnknown)
   WHERE iFormFillId = p_iFormFillId;
END$$

-- Take a submission for sending. Returns claimed = 1 only to the one caller
-- that moved it out of `new` or `retry`, so it is never texted twice.
DROP PROCEDURE IF EXISTS echobeat_usp_VibeSiteFormFill_CLAIM$$
CREATE PROCEDURE echobeat_usp_VibeSiteFormFill_CLAIM(
  IN p_iFormFillId BIGINT,
  IN p_sStatus VARCHAR(16)
)
BEGIN
  UPDATE echobeat_tbl_VibeSiteFormFill
     SET sStatus = p_sStatus, sProviderId = NULL, sDetail = NULL, bOutcomeUnknown = 0, iAttempts = iAttempts + 1
   WHERE iFormFillId = p_iFormFillId AND sStatus IN ('new', 'retry');
  SELECT ROW_COUNT() AS claimed;
END$$

-- Retry from /admin: only a text whose outcome is unknown. That is a `failed`
-- one the carrier did not plainly refuse, or one still `sending` well after the
-- one-minute send limit (EchoService stopped mid-send). The next sweep sends it.
DROP PROCEDURE IF EXISTS echobeat_usp_VibeSiteFormFill_RETRY$$
CREATE PROCEDURE echobeat_usp_VibeSiteFormFill_RETRY(
  IN p_iFormFillId BIGINT
)
BEGIN
  UPDATE echobeat_tbl_VibeSiteFormFill
     SET sStatus = 'retry', sDetail = 'retry requested in /admin'
   WHERE iFormFillId = p_iFormFillId
     AND ((sStatus = 'failed' AND bOutcomeUnknown = 1)
       OR (sStatus = 'sending' AND TIMESTAMPDIFF(SECOND, dtUpdated, CURRENT_TIMESTAMP(3)) >= 120));
  SELECT ROW_COUNT() AS updated;
END$$

DELIMITER ;
