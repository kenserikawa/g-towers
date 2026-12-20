-- Migration: Add measurement fields for signal data quality
-- Run this in your Supabase SQL Editor

-- New nullable columns on pins table
alter table pins add column if not exists cell_id text;
alter table pins add column if not exists measured_rssi_dbm double precision;
alter table pins add column if not exists measurement_device text;
alter table pins add column if not exists data_quality_score integer default 0;

-- Constraints
alter table pins add constraint chk_measured_rssi
  check (measured_rssi_dbm is null or (measured_rssi_dbm >= -140 and measured_rssi_dbm <= 0));

alter table pins add constraint chk_cell_id_length
  check (cell_id is null or length(cell_id) <= 20);

alter table pins add constraint chk_measurement_device_length
  check (measurement_device is null or length(measurement_device) <= 100);

alter table pins add constraint chk_data_quality_score
  check (data_quality_score >= 0 and data_quality_score <= 100);
