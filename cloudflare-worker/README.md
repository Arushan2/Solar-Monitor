# Cloudflare Worker — Daily 11:00 PM Weather → D1 Cron

Triggers every day at **11:00 PM (`Asia/Colombo`)** (`30 17 * * *` UTC) to fetch the finished day's detailed WeatherAPI + Open-Meteo irradiance data (including the `12:00–23:00` slice) from `weather-migrator` and upsert it into **Cloudflare D1**.

## Setup
1. Deploy `weather-migrator/` to Vercel and copy its URL.
2. Update `WEATHER_MIGRATOR_URL` and `database_id` in `wrangler.toml`:
   ```toml
   WEATHER_MIGRATOR_URL = "https://<your-deployed-migrator>.vercel.app/api/finished-day"
   database_id = "<your-cloudflare-d1-database-id>"
   ```
3. (Optional) Set matching `MIGRATOR_SECRET` on Vercel and `npx wrangler secret put MIGRATOR_SECRET`.
4. Deploy Worker:
   ```bash
   cd cloudflare-worker
   npx wrangler deploy
   ```
