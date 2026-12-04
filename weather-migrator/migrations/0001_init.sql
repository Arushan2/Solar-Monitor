-- Cloudflare D1 & SQLite Schema for Detailed Manipay, Jaffna Weather History

CREATE TABLE IF NOT EXISTS weather_daily (
  date TEXT PRIMARY KEY,
  location_name TEXT NOT NULL,
  region TEXT,
  country TEXT,
  lat REAL,
  lon REAL,
  timezone_id TEXT,
  maxtemp_c REAL,
  mintemp_c REAL,
  avgtemp_c REAL,
  maxwind_kph REAL,
  totalprecip_mm REAL,
  totalsnow_cm REAL,
  avgvis_km REAL,
  avghumidity REAL,
  daily_will_it_rain INTEGER,
  daily_chance_of_rain INTEGER,
  uv REAL,
  condition_text TEXT,
  condition_icon TEXT,
  condition_code INTEGER,
  sunrise TEXT,
  sunset TEXT,
  moonrise TEXT,
  moonset TEXT,
  moon_phase TEXT,
  moon_illumination INTEGER,
  raw_json TEXT,
  fetched_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS weather_hourly (
  date_hour TEXT PRIMARY KEY,
  date TEXT NOT NULL,
  hour INTEGER NOT NULL,
  time_epoch INTEGER,
  temp_c REAL,
  feelslike_c REAL,
  windchill_c REAL,
  heatindex_c REAL,
  dewpoint_c REAL,
  condition_text TEXT,
  condition_icon TEXT,
  condition_code INTEGER,
  is_day INTEGER,
  wind_kph REAL,
  wind_degree INTEGER,
  wind_dir TEXT,
  gust_kph REAL,
  pressure_mb REAL,
  precip_mm REAL,
  humidity INTEGER,
  cloud INTEGER,
  vis_km REAL,
  uv REAL,
  will_it_rain INTEGER,
  chance_of_rain INTEGER,
  will_it_snow INTEGER,
  chance_of_snow INTEGER,
  raw_json TEXT,
  fetched_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_weather_hourly_date ON weather_hourly(date);

CREATE TABLE IF NOT EXISTS weather_openmeteo_hourly (
  date_hour TEXT PRIMARY KEY,
  date TEXT NOT NULL,
  hour INTEGER NOT NULL,
  temperature_2m REAL,
  relative_humidity_2m REAL,
  dew_point_2m REAL,
  apparent_temperature REAL,
  precipitation REAL,
  rain REAL,
  weather_code INTEGER,
  pressure_msl REAL,
  surface_pressure REAL,
  cloud_cover INTEGER,
  cloud_cover_low INTEGER,
  cloud_cover_mid INTEGER,
  cloud_cover_high INTEGER,
  wind_speed_10m REAL,
  wind_direction_10m INTEGER,
  wind_gusts_10m REAL,
  shortwave_radiation REAL,
  direct_radiation REAL,
  diffuse_radiation REAL,
  direct_normal_irradiance REAL,
  terrestrial_radiation REAL,
  sunshine_duration REAL,
  is_day INTEGER,
  fetched_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_weather_openmeteo_date ON weather_openmeteo_hourly(date);

CREATE TABLE IF NOT EXISTS ml_models (
  model_name TEXT PRIMARY KEY,
  state_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pv_predictions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trigger_type TEXT NOT NULL,
  sl_date TEXT NOT NULL,
  sl_hour INTEGER NOT NULL,
  today_date TEXT,
  today_predicted_kwh REAL,
  tomorrow_date TEXT,
  tomorrow_predicted_kwh REAL,
  calibration_factor REAL,
  accuracy_pct REAL,
  mae_kw REAL,
  training_days INTEGER,
  hourly_sample_count INTEGER,
  today_hourly_json TEXT,
  tomorrow_hourly_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pv_predictions_created ON pv_predictions(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pv_predictions_type_date ON pv_predictions(trigger_type, sl_date, sl_hour);

CREATE TABLE IF NOT EXISTS powercut_alerts (
  interruption_id TEXT PRIMARY KEY,
  acct_no TEXT NOT NULL,
  acct_name TEXT,
  interruption_type TEXT,
  description TEXT,
  start_time TEXT NOT NULL,
  end_time TEXT NOT NULL,
  notified_new_at TEXT,
  notified_1d_at TEXT,
  notified_1h_at TEXT,
  notified_started_at TEXT,
  raw_json TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_powercut_start ON powercut_alerts(start_time);
