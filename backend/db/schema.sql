-- Solar meter dashboard schema (MySQL 8.0+).
-- Every DATETIME column stores UTC; the API converts to the display timezone
-- (APP_TZ_OFFSET, default +07:00) at read time.

CREATE TABLE IF NOT EXISTS devices (
  device_id    VARCHAR(32)  NOT NULL,
  display_name VARCHAR(100) NULL,
  capacity_wp  INT UNSIGNED NULL,
  created_at   DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (device_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS readings (
  id               BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  device_id        VARCHAR(32)     NOT NULL,
  recorded_at      DATETIME(3)     NOT NULL COMMENT 'Sample timestamp, UTC',
  power_w          DECIMAL(10,2)   NULL COMMENT 'Cleaned power; NULL when the raw value is unusable',
  power_raw_w      DECIMAL(10,2)   NULL COMMENT 'Value exactly as reported by the device',
  energy_total_kwh DECIMAL(12,3)   NOT NULL COMMENT 'Lifetime cumulative meter reading',
  voltage_v        DECIMAL(6,2)    NULL,
  status           ENUM('OK','FAULT','ERROR','OFFLINE','UNKNOWN') NOT NULL DEFAULT 'OK',
  quality_flags    VARCHAR(160)    NOT NULL DEFAULT '' COMMENT 'Comma separated ingest warnings',
  source_file      VARCHAR(255)    NULL,
  source_line      INT UNSIGNED    NULL,
  imported_at      DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  -- Natural key: one sample per device per timestamp. Also serves range scans.
  UNIQUE KEY uq_readings_device_time (device_id, recorded_at),
  CONSTRAINT fk_readings_device FOREIGN KEY (device_id) REFERENCES devices (device_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS import_runs (
  id                 BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  source_file        VARCHAR(255)    NOT NULL,
  rows_parsed        INT UNSIGNED    NOT NULL DEFAULT 0,
  unique_samples     INT UNSIGNED    NOT NULL DEFAULT 0,
  inserted           INT UNSIGNED    NOT NULL DEFAULT 0,
  duplicates_in_file INT UNSIGNED    NOT NULL DEFAULT 0,
  existing_in_db     INT UNSIGNED    NOT NULL DEFAULT 0,
  invalid_rows       INT UNSIGNED    NOT NULL DEFAULT 0,
  started_at         DATETIME(3)     NOT NULL,
  finished_at        DATETIME(3)     NOT NULL,
  duration_ms        INT UNSIGNED    NOT NULL DEFAULT 0,
  summary            JSON            NULL,
  status             ENUM('success','failed') NOT NULL DEFAULT 'success',
  error_message      TEXT            NULL,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS alerts (
  id               BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  device_id        VARCHAR(32)     NOT NULL,
  kind             ENUM('device_status','data_gap') NOT NULL,
  severity         ENUM('warning','critical') NOT NULL,
  status           ENUM('OK','FAULT','ERROR','OFFLINE','UNKNOWN') NULL COMMENT 'Worst status inside a device_status episode',
  started_at       DATETIME(3)     NOT NULL COMMENT 'UTC',
  ended_at         DATETIME(3)     NOT NULL COMMENT 'UTC',
  duration_minutes INT UNSIGNED    NULL,
  sample_count     INT UNSIGNED    NULL,
  message          VARCHAR(255)    NOT NULL,
  created_at       DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at       DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  -- Stable episode identity: rebuilds are idempotent, and only genuinely new
  -- episodes trigger the (optional) webhook.
  UNIQUE KEY uq_alerts_episode (device_id, kind, started_at),
  KEY idx_alerts_started (started_at),
  CONSTRAINT fk_alerts_device FOREIGN KEY (device_id) REFERENCES devices (device_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
