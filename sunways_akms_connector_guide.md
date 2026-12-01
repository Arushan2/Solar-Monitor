# Sunways Inverter Connector for AKMS

**Implementation guide --- draft based on publicly available code and
documentation**

## 1. Goal

Build a backend connector that retrieves inverter telemetry from the
Sunways Portal and forwards normalized readings to the AKMS cloud.

The connector should support:

-   Authentication with the Sunways Portal.
-   Live station/inverter overview retrieval.
-   Historical chart retrieval, once the portal request parameters are
    confirmed.
-   Normalization of Sunways fields into an AKMS data model.
-   Secure publishing to the AKMS API or MQTT broker.
-   Multiple sites and inverters.
-   Retry, token-expiry, logging, and monitoring.

This is a cloud-to-cloud integration. It is separate from the JK BMS
Bluetooth gateway.

## 2. Scope and confidence levels

The following distinctions are important:

### Confirmed from public source code

The `enzosv/sunways-solar-bot` repository contains a login request to:

``` http
POST https://www.sunways-portal.com/api/sys/login/manager
```

Its source also defines station overview fields including `pac`,
`pload`, `soc`, `batteryP`, and energy totals such as `emonth`.

Repository: - https://github.com/enzosv/sunways-solar-bot - Source file:
https://github.com/enzosv/sunways-solar-bot/blob/main/main.go

### Reported endpoint to validate against the current portal

The station overview endpoint identified in the reviewed source/research
is:

``` http
GET https://www.sunways-portal.com/api/sys/curve/station/getSingleStationOverview?id={station_id}
```

Treat this as a candidate endpoint until it has been tested against the
user's current Sunways account and current portal version.

### Historical endpoints: not yet fully verified

The following endpoint names have been reported in community/API
investigations:

``` http
GET /api/sys/curve/station/getGridConnectedData
GET /api/sys/curve/station/getSingleStationDataV2
```

Their exact query parameters, request body, response schema, date/time
semantics, pagination, and availability for this inverter/account are
**not confirmed in this guide**. Do not implement assumptions about
those details. Capture the actual requests made by the current portal
when the user opens historical charts.

### Local network access: separate investigation

A community Python project documents local Sunways communication using
UDP port `8899` for compatible devices, and Modbus TCP port `502` for a
specific V2.0 LAN+Wi-Fi dongle model `WLA0000-01-00P`.

Repository: - https://github.com/Chriss-Leo/sunways

Compatibility with the user's exact STH-3\~6KTL-LS-P inverter and
existing Wi-Fi module is not established. The supplied Wi-Fi module
datasheet describes remote-server data access; it does not confirm a
local API.

## 3. Security first

A Sunways Portal password was previously shared in chat. If it was real:

1.  Change it immediately.
2.  Revoke active sessions or tokens if the portal offers that option.
3.  Enable MFA if available.
4.  Do not put credentials, cookies, authorization tokens, or full login
    payloads in source control, logs, screenshots, or support tickets.

Never send credentials to a third party or paste them into an issue
tracker.

Use a secrets manager or encrypted environment configuration. Restrict
access to the connector service. Redact `Authorization`, cookies,
passwords, and token fields from logs.

The connector should use read-only API calls only. Do not call
configuration, control, or firmware-update endpoints.

## 4. Discover and validate the portal API safely

The current portal UI is the best source for exact live and historical
requests. Since the installation router is not remotely accessible,
begin with the Sunways Portal web interface on a computer.

1.  Sign in to the official Sunways Portal yourself.
2.  Open browser Developer Tools (`F12` or browser menu → Developer
    Tools).
3.  Select **Network** and then **Fetch/XHR**.
4.  Clear the network log.
5.  Open the station overview page.
6.  Record the request URL, HTTP method, query parameters, request body,
    status code, and response JSON for the overview request.
7.  Open the historical chart page.
8.  Change the chart period (day, month, year, or a custom range if
    available).
9.  Record the request generated for each period.
10. Repeat with another date range to see which parameters change.

Before sharing captures, remove: - `Authorization` headers. - `Cookie`
and `Set-Cookie` headers. - Passwords, tokens, account email, phone
number, and personal identifiers. - Any URL query parameter that
contains a credential or token.

Do not export or share a full HAR file unless it has been sanitized. HAR
files often contain reusable session cookies and bearer tokens.

Create a sanitized API contract record with:

  Item                  Record
  --------------------- -------------------------------------
  Portal host           Hostname only
  Endpoint path         Path without secret query values
  HTTP method           GET/POST/etc.
  Required parameters   Names and non-secret example values
  Request body          Redacted example
  Authentication        Header/cookie type; never the value
  Response shape        Redacted JSON
  Timestamp format      Unix, ISO-8601, local time, etc.
  Units                 W, kW, Wh, kWh, %, °C
  Date range behavior   Inclusive/exclusive boundaries
  Pagination            Page, offset, cursor, or none
  Refresh behavior      Observed update interval

## 5. Authentication design

The public repository shows a login-manager request. The reviewed
code/research describes a token returned by login and then supplied on
subsequent API requests. A community report mentions response code
`3010022` as an authentication/re-login condition. These details must be
validated against the current portal.

Do not assume the portal uses a standard OAuth flow. Do not assume a
token refresh endpoint exists.

Recommended connector behavior:

1.  Load credentials from a secret store.
2.  Authenticate using the currently verified portal login contract.
3.  Parse the response and extract the token.
4.  Store the token in memory or encrypted short-lived storage.
5.  Attach the token to subsequent requests using the exact header
    format observed in the portal/repository.
6.  On an authentication-expired response, perform one controlled
    re-login.
7.  Retry the original read request once.
8.  If authentication fails again, mark the connector as `AUTH_FAILED`,
    alert an operator, and stop rapid retries.

Never log the request body or authorization header.

## 6. Candidate live-data request

Candidate endpoint to validate:

``` http
GET https://www.sunways-portal.com/api/sys/curve/station/getSingleStationOverview?id={station_id}
```

The `station_id` is the portal's station identifier. It may not be the
inverter serial number. Do not assume the serial number can be
substituted for the station ID.

The reviewed `sunways-solar-bot` source includes fields such as:

-   `pac` --- PV/AC power field in the source model.
-   `pload` --- load power field.
-   `soc` --- battery state of charge.
-   `batteryP` --- battery power field.
-   `eday`, `emonth`, `eyear`, `etotal` --- energy totals in the source
    model.
-   Unit fields are also present for some measurements.

Confirm exact JSON nesting, capitalization, sign conventions, and units
from a real sanitized response. Do not assume `pac` is DC PV power;
preserve the vendor field name and map it only after confirming its
meaning.

### Live polling recommendation

Start conservatively:

-   Poll live overview every 60 seconds.
-   Increase frequency only after observing portal update cadence and
    confirming no rate limits.
-   Add jitter so all sites do not poll at the same instant.
-   Do not poll faster than the portal's own data refresh rate.
-   Record both `observed_at` (when AKMS fetched it) and the source
    measurement timestamp if provided.

The 60-second interval is an initial engineering recommendation, not a
documented Sunways limit.

## 7. Historical data retrieval

Historical endpoints reported for investigation:

``` http
GET /api/sys/curve/station/getGridConnectedData
GET /api/sys/curve/station/getSingleStationDataV2
```

Do not code production history retrieval until the exact current portal
requests have been captured.

For each historical endpoint, determine:

-   HTTP method.
-   Station ID parameter.
-   Start/end date parameter names and format.
-   Timezone used by the portal.
-   Granularity (for example, 5-minute, 15-minute, hourly, daily).
-   Whether end time is inclusive.
-   Whether results are paginated.
-   Whether the response contains power samples, energy buckets, or
    both.
-   Whether missing intervals are omitted or returned as null/zero.
-   Whether the portal returns historical data only after a station is
    selected.

### Backfill strategy

Once validated:

1.  Fetch one day first.
2.  Compare the result with the portal chart.
3.  Fetch a week and compare totals.
4.  Fetch a month and compare daily energy totals.
5.  Add bounded backfill windows (for example, one day per request)
    until API limits are understood.
6.  Use an idempotent upsert key such as
    `(site_id, inverter_id, metric, source_timestamp)`.
7.  Re-fetch the most recent period periodically to account for portal
    corrections or delayed data.

Do not infer historical power samples from daily energy totals.

## 8. Connector architecture

``` text
Sunways Portal
      |
      v
Sunways API Client
  - authentication
  - token handling
  - request signing/headers as observed
  - retry and rate control
      |
      +----------------------+
      |                      |
      v                      v
Live Overview Poller    History Backfill Worker
      |                      |
      +----------+-----------+
                 |
                 v
          Data Normalizer
                 |
                 v
          AKMS Ingestion API
          or MQTT Publisher
                 |
                 v
           AKMS Database
                 |
                 v
          AKMS Web/Mobile App
```

Keep the Sunways API client separate from the normalizer and AKMS
publisher. This allows the vendor API implementation to change without
changing the AKMS data model.

## 9. Suggested normalized data model

Use a vendor-neutral schema. Preserve raw vendor JSON separately for
troubleshooting and future remapping.

Example telemetry event:

``` json
{
  "schema_version": "1.0",
  "provider": "sunways_portal",
  "site_id": "akms-site-001",
  "inverter_id": "sunways-inverter-001",
  "source_timestamp": null,
  "observed_at": "2026-01-01T12:00:00Z",
  "measurements": {
    "pv_power_w": null,
    "load_power_w": null,
    "battery_power_w": null,
    "battery_soc_pct": null,
    "energy_today_kwh": null,
    "energy_month_kwh": null,
    "energy_year_kwh": null,
    "energy_total_kwh": null
  },
  "quality": {
    "status": "unverified",
    "source": "sunways_portal"
  }
}
```

The `null` values are intentional placeholders. Populate them only after
verifying the source response, unit, and sign convention.

Recommended database columns:

-   `site_id`
-   `inverter_id`
-   `provider`
-   `metric`
-   `value`
-   `unit`
-   `source_timestamp`
-   `observed_at`
-   `quality`
-   `raw_payload_reference`

Use a time-series database such as PostgreSQL with TimescaleDB or
another time-series store already supported by AKMS.

## 10. AKMS ingestion options

### Option A: HTTPS API

Recommended when AKMS already has a backend ingestion endpoint.

Example interface (design only):

``` http
POST /api/v1/telemetry/inverters
Authorization: Bearer <AKMS_SERVICE_TOKEN>
Content-Type: application/json
```

The AKMS token must be a service credential, not the Sunways token.

### Option B: MQTT

Example topic:

``` text
akms/sites/{site_id}/inverters/{inverter_id}/telemetry
```

Use TLS, per-connector credentials, topic-level ACLs, and a unique
client ID.

Do not expose the Sunways token to the mobile app or publish it to MQTT.

## 11. Reliability and operations

Implement:

-   Exponential backoff with jitter for transient errors.
-   A maximum retry count per poll cycle.
-   One re-authentication attempt for confirmed token expiry.
-   Circuit breaker after repeated portal failures.
-   Per-site polling schedules.
-   Metrics for last successful poll, request latency, auth failures,
    and data age.
-   Alerts when telemetry becomes stale.
-   A dead-letter/error queue for responses that cannot be parsed.
-   API response schema versioning and regression tests.

Do not retry authentication failures continuously. Do not treat a
missing measurement as zero.

## 12. Multi-site and multi-inverter support

Create a connector configuration per AKMS site:

``` yaml
provider: sunways_portal
site_id: akms-site-001
station_id: "<portal-station-id>"
inverters:
  - inverter_id: sunways-inverter-001
    serial_number: "<serial-number>"
polling:
  live_interval_seconds: 60
  history_enabled: true
secrets:
  credential_ref: "secrets/sunways/site-001"
```

This is a configuration example. Store the actual credentials in a
secret manager, not in this YAML file or Git.

Do not assume one portal station equals one inverter until verified. The
supplied Wi-Fi module datasheet lists a maximum of one inverter for that
module, but other station configurations may differ.

## 13. Testing checklist

### Authentication

-   [ ] Login works with a test account.
-   [ ] Token is not logged.
-   [ ] Expired-token response is recognized.
-   [ ] Re-login succeeds.
-   [ ] Failed login does not cause rapid retry loops.

### Live data

-   [ ] Station ID is confirmed.
-   [ ] Overview endpoint is confirmed against the current portal.
-   [ ] Field names and nesting are documented.
-   [ ] Units are verified.
-   [ ] Battery power sign convention is verified.
-   [ ] Source timestamps and timezone are understood.
-   [ ] Values match the portal UI within expected refresh delay.

### History

-   [ ] Historical endpoint and method are confirmed.
-   [ ] Date parameters and timezone are confirmed.
-   [ ] Day/week/month requests work.
-   [ ] Pagination and maximum date range are understood.
-   [ ] Aggregated energy matches portal charts.
-   [ ] Duplicate points are safely upserted.

### AKMS

-   [ ] Site and inverter mapping is correct.
-   [ ] Ingestion authentication is separate from Sunways
    authentication.
-   [ ] Stale data is visibly marked.
-   [ ] Raw response is retained securely for debugging.
-   [ ] Connector can recover after network outage.

## 14. Known limitations and open questions

1.  The portal API is unofficial and may change without notice.
2.  The current live overview endpoint should be verified against the
    user's portal version.
3.  Historical endpoint names have been identified, but their exact
    parameters and response schema are not yet verified.
4.  Sunways API rate limits and data refresh intervals are not
    documented in the reviewed material.
5.  Compatibility with the exact STH-3\~6KTL-LS-P firmware has not been
    independently tested.
6.  The existing Wi-Fi module datasheet specifies remote-server data
    access; local API access is not confirmed.
7.  Local UDP/Modbus access is a separate option and requires access to
    the installation network and compatible hardware/firmware.

## 15. References

-   Sunways Solar Bot: https://github.com/enzosv/sunways-solar-bot
-   Sunways Solar Bot source:
    https://github.com/enzosv/sunways-solar-bot/blob/main/main.go
-   Community Sunways local-network library:
    https://github.com/Chriss-Leo/sunways
-   Sunways Portal: https://www.sunways-portal.com/

## 16. Recommended implementation order

1.  Capture and document sanitized live overview request/response from
    the current portal.
2.  Implement authentication and one live overview poll.
3.  Compare readings with the official portal UI.
4.  Normalize and publish live readings to AKMS.
5.  Capture historical chart requests and validate their parameters.
6.  Implement bounded history backfill and idempotent storage.
7.  Add multi-site configuration, monitoring, and alerting.
8.  Investigate local UDP/Modbus access as an optional independent data
    path.

**Do not treat this connector as production-ready until the current
portal's authentication, live response, and historical response have
been validated with sanitized captures.**
