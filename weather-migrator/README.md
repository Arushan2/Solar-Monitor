# Manipay, Jaffna Weather History Migrator (SQLite → Cloudflare D1)

Standalone external application for fetching detailed hourly + daily weather history from **2026-11-23** onward for **Manipay, Jaffna** into **SQLite** and migrating to **Cloudflare D1**.

## 1. Local Usage
```bash
cd weather-migrator
npm run fetch       # Fetches 2026-11-23 -> today into data/weather_manipay.sqlite
npm run export-d1   # Generates migrations/0002_data_dump.sql for Cloudflare D1
npm start           # Starts HTTP API on http://localhost:8790
```

## 2. Migrate SQLite to Cloudflare D1
### Option A: Using Wrangler CLI
```bash
npx wrangler d1 create manipay_weather
npx wrangler d1 execute manipay_weather --remote --file=migrations/0001_init.sql
npx wrangler d1 execute manipay_weather --remote --file=migrations/0002_data_dump.sql
```

### Option B: Direct Cloudflare D1 API Sync
Set `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_D1_DATABASE_ID`, and `CLOUDFLARE_API_TOKEN`, then run:
```bash
npm run sync-d1
```
Or call `POST https://<your-migrator>.vercel.app/api/migrate-d1`.

## 3. Deploy as External App on Vercel
- **Root Directory:** `weather-migrator`
- **Framework Preset:** `Other`
- **Node.js Version:** `22.x` (supports `node:sqlite`)
- **Env Vars:** `WEATHERAPI_KEY`, `WEATHERAPI_LOCATION`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_D1_DATABASE_ID`, `CLOUDFLARE_API_TOKEN`
