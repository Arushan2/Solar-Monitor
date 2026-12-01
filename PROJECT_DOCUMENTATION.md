# Solar Monitor — Project Documentation

## Purpose

Solar Monitor is a local React dashboard for reading live telemetry and chart data from a Sunways Portal station. It combines a browser UI with a local Node.js connector so portal credentials and tokens do not have to be stored in browser local storage.

The configured default station is `1969676104058744834`.

## Architecture

```text
React dashboard (browser)
        |
        | HTTP, same origin
        v
Local Node.js connector (server.mjs)
        |
        | authenticated HTTPS requests
        v
Sunways Portal
```

The connector listens only on `127.0.0.1:8787` by default. It serves the production React build from `dist/` and exposes a small local API under `/api/session`.

## Project files

| Path | Role |
| --- | --- |
| `src/main.jsx` | React dashboard, sign-in UI, live metrics, flow diagram, history chart, and raw-response panel. |
| `src/styles.css` | Responsive visual styling for desktop and mobile. |
| `server.mjs` | Local HTTP server, Sunways authentication flow, cookie/token handling, and portal API proxy. |
| `package.json` | Node/Vite scripts and frontend dependencies. |
| `index.html` | Vite HTML entry point. |
| `sunways_akms_connector_guide.md` | Original research and integration guidance. |
| `README.md` | Short setup instructions. |

## Start the application

```bash
npm install
npm run dev
```

Open [http://localhost:8787](http://localhost:8787), enter the portal email, ordinary password, and station ID, then select **Sign in**.

`npm run dev` builds the React client and starts the local server. Stop it with `Ctrl+C`.

## Sunways authentication flow

The connector follows the current web portal behavior:

1. Posts the email to `/account/v1/user/emailExists`.
2. Converts the ordinary password to `Base64(MD5(password-as-hex-text))`.
3. Posts the email, transformed password, and `channel: 1` to `/account/v1/authLogin`.
4. Creates a PKCE verifier/challenge pair.
5. Requests an authorization code from `/account/v1/authorize`.
6. Exchanges the code at `/account/v1/token` for an access token.
7. Sends the access token to live and chart endpoints using both `token` and `Authorization: Bearer …` headers.

The portal password, portal cookies, access token, and refresh token remain only in the Node.js process memory. The browser receives only an httpOnly local session ID cookie. Restarting the connector clears all sessions and requires sign-in again.

## Local API

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/api/session` | Returns local sign-in status and the active station ID. |
| `POST` | `/api/session/login` | Starts the Sunways sign-in flow. JSON body: `email`, `password`, `stationId`. |
| `POST` | `/api/session/logout` | Removes the in-memory local session. |
| `GET` | `/api/session/live` | Reads the current station overview. |
| `GET` | `/api/session/chart?period=day` | Reads portal chart data. Valid periods: `day`, `month`, `year`, `total`. |

## Portal endpoints used

| Endpoint | Use |
| --- | --- |
| `/account/v1/user/emailExists` | Email validation prior to sign-in. |
| `/account/v1/authLogin` | Credentials-to-authorization-state step. |
| `/account/v1/authorize` | PKCE authorization-code request. |
| `/account/v1/token` | Authorization-code token exchange. |
| `/monitor/core/power/station/overview/getSingleStationOverview` | Live station overview. |
| `/monitor/core/power/station/overview/getGridConnectedData` | Day/month/year/total history chart. |

The portal is unofficial from this app’s perspective and can change its contracts without notice.

## Live data mapped in the dashboard

| Portal field | Dashboard meaning |
| --- | --- |
| `pac` / `pacUnit` | Current solar generation. |
| `pLoad` / `pLoadUnit` | Current home consumption. |
| `pmeterTotal` / `pmeterTotalUnit` | Grid power. Consult `pmeterTotalOrgin` for direction/sign interpretation. |
| `batteryP` / `batteryPUnit` | Current battery power. |
| `soc` | Battery state of charge, percent. |
| `totalBackupPower` / `totalBackupPowerUnit` | Backup output. |
| `eDay`, `eMonth`, `eTotal` | Daily, monthly, and lifetime energy. |
| `earningsDay`, `earningsMonth`, `earningsTotal` | Monetary figures shown in portal currency. |
| `instatlledPowerValue` / `instatlledPowerUnit` | Installed system capacity. The vendor field spelling is preserved. |
| `allInverterOffline` | Inverter online/offline status. |

## Dashboard behavior

- Live data refreshes every 60 seconds and can be manually refreshed by reloading the page.
- The live energy-flow panel presents Solar → Inverter → Home plus Grid and Battery values.
- The chart section requests real portal history for the selected period and draws the series returned in the portal `config` and `curve` arrays.
- **Raw portal data** remains available in the expandable panel for debugging and verifying future portal changes.

## Verification

Run the following before handoff or deployment:

```bash
npm run build
node --check server.mjs
```

## Security and deployment notes

- Never commit real passwords, cookies, access tokens, refresh tokens, or raw support captures containing them.
- The local server is intentionally bound to loopback only. Do not expose it directly to the internet.
- For multi-user or hosted deployment, run behind HTTPS, add proper user authentication, and move credential storage to an encrypted secrets manager.
- Retain raw portal responses only when needed for debugging and protect them as potentially sensitive telemetry.
- History response shape and rates should be monitored because the Sunways Portal can change without notice.
