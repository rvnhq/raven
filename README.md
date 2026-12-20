![raven](./docs/raven-logo-horizontal-full-light.png)

<div align="center">

[![CI](https://github.com/rvnhq/raven/actions/workflows/ci.yml/badge.svg)](https://github.com/rvnhq/raven/actions/workflows/ci.yml) [![build](https://github.com/rvnhq/raven/actions/workflows/build.yml/badge.svg)](https://github.com/rvnhq/raven/actions/workflows/build.yml) [![Rust](https://img.shields.io/badge/rust-1.95%2B-orange?logo=rust)](https://www.rust-lang.org/) [![codecov](https://codecov.io/gh/rvnhq/raven/graph/badge.svg)](https://app.codecov.io/github/rvnhq/raven) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE) [![Release](https://img.shields.io/github/v/release/rvnhq/raven?display_name=tag&sort=semver)](https://github.com/rvnhq/raven/releases)

</div>

Raven is a self-hosted Linux monitoring and log collection tool. Each agent connects outbound to a central server over gRPC. The server stores metrics in VictoriaMetrics, logs in ClickHouse, and users, agent tokens, and registrations in SQLite. The same HTTP service serves the dashboard and its API.

## Run a demo from this repo

Use a Linux machine with Docker and the Compose plugin, Rust 1.95 or newer, a C/C++ build toolchain, CMake, pkg-config, protoc, Bun 1.x, and OpenSSL. Run the commands in Bash from the repository root. Allow ports 8080, 9090, 8123, and 8428 to be used on the demo machine. Use a private machine or network for this walkthrough. Compose publishes the storage ports, and the live-log WebSocket currently accepts connections without a dashboard login.

### 1. Start the server

The development Compose file starts the two storage services. Build the dashboard once so the Rust server can serve it. The following commands create a separate demo database and signing key on the first run.

```bash
umask 077
mkdir -p .dev/demo
if [ ! -f .dev/demo/server.toml ]; then
  sed -e "s/CHANGE_ME_LONG_RANDOM_SECRET/$(openssl rand -hex 32)/" \
      -e 's|./raven-dev.db|./.dev/demo/raven.db|' \
      config/server.toml > .dev/demo/server.toml
fi
docker compose -f docker-compose.dev.yml up -d --wait
(cd dashboard && bun install --frozen-lockfile && bun run build)
SQLX_OFFLINE=true cargo run --locked -p raven-server -- --config .dev/demo/server.toml
```

Leave that terminal running. In a second terminal, run `curl -fsS http://localhost:8080/readyz`. Expect `ok` once SQLite, VictoriaMetrics, and ClickHouse respond. Open **http://localhost:8080**, create the first admin account, and sign in. Under **Settings → Agent Tokens**, enter a name such as `demo-host`, click **Create token**, and copy the token immediately.

### 2. Connect an agent

In the second terminal, run the following from the repository root. Paste the token when prompted. This creates a demo agent configuration, a writable buffer for unsent data, and one plain-text log source.

```bash
umask 077
token=$(bash -c 'read -rsp "Agent token: " value </dev/tty && printf "%s" "$value"')
echo
if [ -n "$token" ]; then
sed -e 's/__SERVER_ADDRESS__/127.0.0.1:9090/' \
    -e "s/__TOKEN__/$token/" -e 's/__TLS__/false/' \
    -e 's|# wal_path = "__WAL_PATH__"|wal_path = ".dev/demo/transport.wal"|' \
    config/agent.toml.template > .dev/demo/agent.toml
touch .dev/demo/app.log
cat >> .dev/demo/agent.toml <<EOF

[[logs]]
name = "demo-app"
path = "$PWD/.dev/demo/app.log"
format = "plain"
stream = "stdout"
EOF
else
  echo "Empty token. Run this step again and paste the token at the prompt." >&2
fi
unset token
```

Start the agent after saving the token.

```bash
cargo run --locked -p raven-agent -- --config .dev/demo/agent.toml
```

Open **Agents** and select your machine by hostname. With the template settings the agent samples metrics every 10 seconds and sends heartbeats every 30 seconds. Allow a few samples for the charts to populate. To connect another Linux machine, repeat the agent setup with its own token and set `[server].address` to the central server's reachable hostname or IP plus `:9090`. Port 8080 is for the browser.

### 3. Verify log ingestion

Open **Logs**, select **Live Tail**, and enter `demo-app` in the app filter. In a third terminal at the repository root, append a fresh line after the agent is running.

```bash
echo "raven demo $(date -Is)" >> .dev/demo/app.log
```

Watch for the line in the live view. Switch off live mode and search for `raven demo` to check stored history. If the agent appears but the line does not, check the configured path and read permissions, then check `/readyz` for storage errors.

To stop the demo, press Ctrl-C in the agent and server terminals and run `docker compose -f docker-compose.dev.yml down`. The named storage volumes and files in `.dev/demo` persist. On the next run, start the storage services and reuse both configuration files.

## Install a published release

Use a published tag with a completed server image build. On the server, install Docker with Compose, curl, Bash, and OpenSSL. Set the tag and dashboard address below to match your deployment. The HTTP example is for a trusted private network.

```bash
read -rp 'Published Raven tag (including v): ' version
read -rp 'Dashboard URL (e.g. http://192.168.1.20:8080): ' dashboard_url
base="https://github.com/rvnhq/raven/releases/download/$version"
curl -fsSLo install-server.sh "$base/install-server.sh"
sudo bash install-server.sh --version "$version" --public-url "$dashboard_url"
sudo docker compose --project-directory /opt/raven ps
curl -fsS "$dashboard_url/readyz"
```

Open that URL and create an admin account and agent token as in step 1. On each monitored Linux host (x86-64 or ARM64 with systemd and GNU utilities), run the following. Enter the same release tag and the server's gRPC address, such as `192.168.1.20:9090`.

```bash
read -rp 'Published Raven tag (including v): ' version
read -rp 'Server host:port: ' address
read -rsp 'Agent token: ' token; echo
curl -fsSLo install.sh "https://github.com/rvnhq/raven/releases/download/$version/install.sh"
sudo bash install.sh --version "$version" --server "$address" --token "$token" --tls false
unset token
sudo systemctl status raven-agent --no-pager
sudo journalctl -u raven-agent -n 50 --no-pager
```

Edit `/etc/raven/agent.toml` and run `sudo systemctl restart raven-agent` after changing log sources, address, or token. A repeat install preserves the active config and writes a `.new` template alongside it. Server configuration is in `/etc/raven/server.toml`. Inspect server output with `sudo docker compose --project-directory /opt/raven logs --tail=100 raven-server`.

For encrypted gRPC, configure the server's `[tls]` section with `enabled = true`, `cert_path`, and `key_path`. Bind-mount the certificate and key read-only into the server container at those paths and recreate it with Compose. Set the agent's `[server].tls = true`, use a hostname covered by the certificate, and set `tls_ca_cert_path` for a private CA. Dashboard HTTPS requires an HTTPS reverse proxy and a matching `public_base_url`.

## Using Raven

| Task                    | How to use it                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Inspect a host          | Open **Agents**, select a hostname, and change the time window to inspect CPU, memory, disk, load, and network charts. Open the host's logs from its detail page.                                                                                                                                                                                                                                                   |
| Search history          | In **Logs**, select a time range and filter by hostname, app (the log source name), stdout/stderr, or message text. Page through the results.                                                                                                                                                                                                                                                                       |
| Follow new lines        | Enable **Live Tail** before generating output. Narrow the stream by host and app. Use the pause and resume controls while inspecting lines.                                                                                                                                                                                                                                                                         |
| Collect more files      | Add one `[[logs]]` block per source. For plain files use `format = "plain"` and `stream = "stdout"` or `"stderr"`. For PM2, point these blocks at the application's output and error files. For Docker's json-file driver use `format = "docker-json"` and the container's `*-json.log` path. Paths support globs. The agent account needs directory traversal and file read access. Restart the agent after edits. |
| Check offline buffering | In the local demo, stop only the server, append a fresh log line with the agent still running, then restart the server with the same config. Search history for the line after reconnect. The agent retries and replays its on-disk buffer. Set `[transport].wal_path` and `wal_max_size_mb` for its location and size limit.                                                                                       |
| Manage access           | In **Settings → Agent Tokens**, create or revoke tokens. To retire a host, stop its agent, revoke its dedicated token, and remove the registration from **Agents**. A running agent with a valid token can register again.                                                                                                                                                                                          |
| Manage accounts         | Admins can create and remove accounts in **Settings → Users** and choose the member or admin role at creation. Use **Settings → Profile** to change your own password.                                                                                                                                                                                                                                              |

The Alerts screen is a preview. Alert evaluation, rule-management endpoints, and Slack, Discord, or email delivery are unimplemented. Dashboard authentication currently uses local accounts.

## Documentation

See the [technical documentation](./docs/) for the architecture and the [implementation specification](./docs/spec.md) for the project design.

## License

Raven is distributed under the [MIT License](./LICENSE).
