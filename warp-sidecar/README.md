# DinoCode WARP Sidecar

Small Bun/TypeScript service that manages **Cloudflare WARP** in *proxy mode* on
Windows and exposes a local HTTP API for IP rotation. Started automatically as a
child process by DinoCode Desktop; can also be run manually.

## Prerequisites (Windows)

1. Install Cloudflare WARP — the sidecar does **not** install it for you:

   ```powershell
   winget install Cloudflare.Warp
   ```

   or download from https://1.1.1.1/. `warp-cli.exe` must be reachable in `PATH`
   (default location: `%LOCALAPPDATA%\Programs\Cloudflare WARP\warp-cli.exe`).

2. [Bun](https://bun.sh) ≥ 1.0 (`winget install Oven-sh.Bun`).

## Run

```powershell
bun run src/index.ts          # or: bun start
```

Listens on `http://127.0.0.1:40100` by default.

## Configuration (env)

| Variable          | Default     | Meaning                                   |
|-------------------|-------------|-------------------------------------------|
| `WARP_PROXY_PORT` | `40000`     | Port WARP serves its HTTP proxy on        |
| `API_PORT`        | `40100`     | Port of this sidecar's HTTP API           |
| `WARP_CLI_PATH`   | `warp-cli`  | Path to the warp-cli binary               |
| `IP_ECHO_URL`     | `https://ifconfig.me/ip` | Exit-IP probe endpoint      |

## HTTP API

### `GET /health`

```json
{ "ok": true, "warpCli": "2024.12.0", "proxyUp": true }
```

If `warp-cli` is missing, `installHint` contains the `winget` instruction.

### `GET /current`

```json
{ "ip": "188.114.96.x", "since": "2026-12-28T09:00:00.000Z" }
```

Exit IP obtained by requesting `https://ifconfig.me/ip` through
`http://127.0.0.1:<WARP_PROXY_PORT>`. Returns `503` while unavailable.

### `POST /rotate`

Performs `registration new` (with legacy fallback `reg new`, then
`settings reset` + `registration new`), re-asserts proxy mode, reconnects, waits
for the proxy to come back and returns the new exit IP:

```json
{ "ip": "141.101.68.x", "previous": "188.114.96.x" }
```

Rotations are serialized with a mutex — concurrent callers queue up.

### `POST /fix`

Full recovery: `disconnect` → `settings reset` → `registration new` →
proxy-mode reconfiguration → `connect`. Returns `{ "ok": true, "ip": ... }`.

## Manual verification

```powershell
# current exit IP via WARP proxy (should NOT be your real IP):
curl --proxy http://127.0.0.1:40000 https://ifconfig.me/ip

# rotate:
curl -X POST http://127.0.0.1:40100/rotate
```

## Notes

- Supports both modern (`mode proxy`, `proxy port N`) and legacy
  (`set-mode proxy`, `set-proxy-port N`) warp-cli syntaxes; dialect is detected
  from `--help`.
- Logs go to stdout with ISO timestamps and never contain device keys or
  registration tokens.
- Tests: `bun test` (uses a mocked warp-cli, no real WARP required).
