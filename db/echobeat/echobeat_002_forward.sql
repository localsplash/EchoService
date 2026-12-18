-- EchoBeat: forwarding. Each inbound message to a client number is announced
-- once, by SMS, to that client's forward_to_number. Applied by deploy/echobeat's
-- `echobeat-migrate` job after echobeat_001_spam.sql.
--
-- echo_service writes only through procedures (it holds EXECUTE on echo_db);
-- echo_web and echo_service read this table with their SELECT grant.

-- One row per inbound message that forwarding acted on. The row is written
-- before the SMS is sent, and a message with a row is never picked up again,
-- so no message is announced twice.
--   sStatus  sending      claimed, the send is in progress (or the process
--                         stopped mid-send: left for a person to retry)
--            sent         Tychron accepted it
--            delivered    Tychron's delivery report: delivered
--            undelivered  Tychron's delivery report: not delivered
--            retry        not sent; the next sweep tries again
--            failed       not sent, or unknown; waits for Retry in /admin
--            dry-run      would have been sent; dry-run mode sends nothing
-- Messages forwarding never acts on (spam, unlisted number, the client's own
-- phone, older than the window) have no row.
CREATE TABLE IF NOT EXISTS echobeat_tbl_Forward (
  iMessageId BIGINT NOT NULL PRIMARY KEY,
  iBusinessNumber BIGINT NOT NULL,
  iForwardToNumber BIGINT NOT NULL,
  sStatus VARCHAR(16) NOT NULL,
  sTychronId VARCHAR(64) CHARACTER SET latin1 COLLATE latin1_general_cs NULL,
  sDetail VARCHAR(255) NULL,
  iAttempts INT NOT NULL DEFAULT 1,
  dtCreated DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  dtUpdated DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_forward_tychron (sTychronId),
  INDEX idx_forward_status (sStatus, dtUpdated),
  INDEX idx_forward_updated (dtUpdated),
  CONSTRAINT fk_forward_message FOREIGN KEY (iMessageId)
    REFERENCES sms_tbl_Message(iMessageId) ON DELETE CASCADE
) ENGINE=InnoDB;

DELIMITER $$

-- Take a message for sending. Returns claimed = 1 only to the one caller that
-- created the row (a new message) or moved it out of `retry`.
DROP PROCEDURE IF EXISTS echobeat_usp_Forward_CLAIM$$
CREATE PROCEDURE echobeat_usp_Forward_CLAIM(
  IN p_iMessageId BIGINT,
  IN p_iBusinessNumber BIGINT,
  IN p_iForwardToNumber BIGINT,
  IN p_sStatus VARCHAR(16)
)
BEGIN
  DECLARE v_claimed INT DEFAULT 0;
  INSERT IGNORE INTO echobeat_tbl_Forward (iMessageId, iBusinessNumber, iForwardToNumber, sStatus)
  VALUES (p_iMessageId, p_iBusinessNumber, p_iForwardToNumber, p_sStatus);
  SET v_claimed = ROW_COUNT();
  IF v_claimed = 0 THEN
    UPDATE echobeat_tbl_Forward
       SET sStatus = p_sStatus, iForwardToNumber = p_iForwardToNumber,
           sTychronId = NULL, sDetail = NULL, iAttempts = iAttempts + 1
     WHERE iMessageId = p_iMessageId AND sStatus = 'retry';
    SET v_claimed = ROW_COUNT();
  END IF;
  SELECT v_claimed AS claimed;
END$$

-- Record what happened to a claimed message.
DROP PROCEDURE IF EXISTS echobeat_usp_Forward_SET$$
CREATE PROCEDURE echobeat_usp_Forward_SET(
  IN p_iMessageId BIGINT,
  IN p_sStatus VARCHAR(16),
  IN p_sTychronId VARCHAR(64),
  IN p_sDetail VARCHAR(255)
)
BEGIN
  UPDATE echobeat_tbl_Forward
     SET sStatus = p_sStatus,
         sTychronId = COALESCE(p_sTychronId, sTychronId),
         sDetail = LEFT(p_sDetail, 255)
   WHERE iMessageId = p_iMessageId;
END$$

-- A delivery report for a forward, found by Tychron's id. Returns updated = 1
-- when the id was a forward's.
DROP PROCEDURE IF EXISTS echobeat_usp_ForwardReport_SET$$
CREATE PROCEDURE echobeat_usp_ForwardReport_SET(
  IN p_sTychronId VARCHAR(64),
  IN p_sStatus VARCHAR(16),
  IN p_sDetail VARCHAR(255)
)
BEGIN
  UPDATE echobeat_tbl_Forward
     SET sStatus = p_sStatus, sDetail = LEFT(p_sDetail, 255)
   WHERE sTychronId = p_sTychronId;
  SELECT ROW_COUNT() AS updated;
END$$

-- Retry from /admin: a message that was not (or may not have been) sent goes
-- back to `retry`, and the next sweep sends it if it is still not spam.
DROP PROCEDURE IF EXISTS echobeat_usp_Forward_RETRY$$
CREATE PROCEDURE echobeat_usp_Forward_RETRY(
  IN p_iMessageId BIGINT
)
BEGIN
  UPDATE echobeat_tbl_Forward
     SET sStatus = 'retry', sDetail = 'retry requested in /admin'
   WHERE iMessageId = p_iMessageId AND sStatus IN ('failed', 'sending', 'undelivered', 'retry');
  SELECT ROW_COUNT() AS updated;
END$$

DELIMITER ;
