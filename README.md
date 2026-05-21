# DevForge

A local browser-based agent workbench for running Codex, Claude, Hermes, OpenClaw, or a mock agent against one project workspace.

## Run

```bash
cd /home/shade/projects/devforge
HOST=0.0.0.0 PORT=3300 DEVFORGE_WORKSPACE=/home/shade/projects/financial-dashboard DEVFORGE_WORKSPACE_ALLOWLIST=/home/shade/projects DEVFORGE_TOKEN=choose-a-long-token npm start
```

Open http://10.0.0.2:3300 from the LAN, or http://localhost:3300 locally.

## Security controls

- Set `DEVFORGE_TOKEN` before exposing the app on the LAN. All `/api/*` routes require it when configured.
- The legacy `COCKPIT_TOKEN` name still works as a compatibility alias, but new deployments should use `DEVFORGE_TOKEN`.
- The browser stores the token in `localStorage`, sends it as `X-DevForge-Token`, and also sets a same-site cookie so EventSource session streams can authenticate.
- `DEVFORGE_WORKSPACE` is constrained by `DEVFORGE_WORKSPACE_ALLOWLIST` when provided.
- Point `DEVFORGE_WORKSPACE_ALLOWLIST` at `/home/shade/projects` to let the project switcher list real local project folders from the top-left selector.
- If no allow-list is provided, only the configured workspace root is allowed.
- Legacy `COCKPIT_WORKSPACE` and `COCKPIT_WORKSPACE_ALLOWLIST` still work as compatibility aliases.

Example with an explicit allow-list:

```bash
HOST=0.0.0.0 \
PORT=3300 \
DEVFORGE_WORKSPACE=/home/shade/projects/financial-dashboard \
DEVFORGE_WORKSPACE_ALLOWLIST=/home/shade/projects/financial-dashboard:/home/shade/projects/mission-control \
DEVFORGE_TOKEN=choose-a-long-token \
npm start
```

## Installed service

The active local service is managed as a user-level systemd unit:

```bash
systemctl --user status devforge.service
systemctl --user restart devforge.service
journalctl --user -u devforge.service -f
```

A token-bearing env file lives outside the repo at:

```text
/home/shade/.config/devforge/devforge.env
```

The repo includes a non-secret service template at `systemd/devforge.service`.

## Agents

DevForge can launch Codex, Claude, Hermes, OpenClaw, or the mock agent. The current implementation uses one-shot adapters for real agents and runs each message in the selected project folder. Use `HERMES_CMD=/path/to/hermes`, `CODEX_CMD=/path/to/codex`, `CLAUDE_CMD=/path/to/claude`, or `OPENCLAW_CMD=/path/to/openclaw` for custom commands.
