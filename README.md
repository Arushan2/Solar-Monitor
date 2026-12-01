# Solar Monitor

React dashboard plus a small local session service for displaying a Sunways Portal station overview.

## Run it

```bash
npm install
npm run dev
```

Open [http://localhost:8787](http://localhost:8787) and sign in. The configured station ID is `1969676104058744834`. The password is held only in the local server process, not in the browser, source files, or local storage.

The current portal uses `/account/v1/user/emailExists`, then `/account/v1/authLogin` with `Base64(MD5(plain password rendered as hex text))` and `channel: 1`; it does not use the old `salt` login flow. Enter your ordinary portal password in the app, not a captured request-payload value. The server follows the subsequent portal authentication redirect, keeps portal cookies in memory, and automatically signs in again if that session expires while it is running.

## Important integration note

The Sunways live endpoint is a candidate from the supplied guide:

`GET /api/sys/curve/station/getSingleStationOverview?id={station_id}`

The local session service avoids browser CORS restrictions and uses an httpOnly cookie only to identify the local in-memory session. Restarting the service clears sessions and requires a new sign-in. For a production deployment, put it behind HTTPS and use a managed encrypted credential store if persistent auto-login is required.

The dashboard intentionally shows the raw response and original field names (`pac`, `pload`, `batteryP`, `soc`, `eday`, `etotal`) until those mappings are verified.
