# Telemetry

Observability through environment-configured metrics, structured logs, W3C traces, and session usage export.

## Configuration (Environment Variables)

Telemetry is configured via environment variables read by `loadTelemetryConfig(env?)` (there is no `.helm/telemetry.json` file):

| Variable | Values | Default |
|----------|--------|---------|
| `HELM_TELEMETRY_ENABLED` | `1` / `0` | `0` |
| `HELM_METRICS_EXPORTER` | `console`, `file`, `none` | `file` when enabled, else `none` |
| `HELM_LOGS_EXPORTER` | `console`, `file`, `none` | `file` when enabled, else `none` |
| `HELM_TRACES_EXPORTER` | `console`, `file`, `none` | `none` |
| `HELM_TELEMETRY_DIR` | Directory path | `~/.helm/telemetry` |
| `HELM_LOG_USER_PROMPTS` | `1` / `0` | `0` |
| `HELM_LOG_TOOL_CONTENT` | `1` / `0` | `0` |
| `HELM_TELEMETRY_VERBOSE` | `1` / `0` | `0` |

## `TelemetryManager`

```typescript
import { TelemetryManager, loadTelemetryConfig } from '@helm/telemetry';

const config = loadTelemetryConfig();
const telemetry = new TelemetryManager(config);

telemetry.startSession('session-1', 'deepseek-v4-flash', 'deepseek');
telemetry.recordApiRequest(250, 120, 40, 'deepseek-v4-flash');
telemetry.recordToolCall('read', 12, false);
telemetry.recordHookExecute('pre:tool', 5);

const { traceId, spanId } = telemetry.traces.startSpan('tool:read');
telemetry.traces.endSpan(spanId, 'ok');

telemetry.endSession();
telemetry.shutdown();
```

- `traceId` is a 32-character lowercase hex W3C ID; `spanId` is a 16-character lowercase hex ID.
- When any exporter is set to `file`, a shared `FileExporter` writes metrics, logs, traces, and session summaries (`usage.jsonl`) into `HELM_TELEMETRY_DIR` (`~/.helm/telemetry` by default).

## CLI Flags

```bash
# Disable telemetry
pnpm repl --no-telemetry

# Verbose logging
pnpm repl --telemetry-verbose
```

## Exporters

| Exporter | Description |
|----------|-------------|
| `console` | Writes structured telemetry records to console |
| `file` | Persists JSONL output under `HELM_TELEMETRY_DIR` (incl. `usage.jsonl`) |
| `none` | Uses `NoopExporter` (discards all data) |
