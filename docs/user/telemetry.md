# Product usage data and diagnostics

Context sends no in-app telemetry.

In Context builds, telemetry is disabled and locked off:

- No usage events, install IDs, or automatic crash/error reports are sent.
- No default telemetry ingest endpoint is configured.
- Relay connection diagnostics are disabled.

## What still leaves your machine

Disabling telemetry does not stop traffic that features you explicitly use depend on, such as requests to the AI providers, MCP servers, and connectors you configure.

## Export diagnostics to your own OpenTelemetry receiver

If you run your own OpenTelemetry collector, you can still opt into exporting local server traces, metrics, and logs directly to your own receiver. This is separate from in-app telemetry and is off unless you configure an endpoint.

Open **Settings → Maintenance → Diagnostics** (per environment), enter OTLP HTTP endpoints (for example `http://localhost:4318/v1/traces`), save, and restart the server. Use **Test** to check the connection.

`T3CODE_OTLP_*_URL` and the standard `OTEL_EXPORTER_OTLP_*` variables override saved settings. For auth and protobuf, use `T3CODE_OTLP_HEADERS` / `T3CODE_OTLP_PROTOCOL=http/protobuf` or the standard `OTEL_EXPORTER_OTLP_*` equivalents.

Saved endpoints are sent without headers. For a receiver that needs auth headers, set its endpoint with `T3CODE_OTLP_*_URL` plus `T3CODE_OTLP_HEADERS`, or with `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT` plus the matching `OTEL_EXPORTER_OTLP_[<SIGNAL>_]HEADERS`.
