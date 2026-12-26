---
name: localmcp-bootstrap
description: "Continuity workflows for cloud AI clients using LocalMCP: (1) auto-reconnect with offline backoff when the LocalMCP connector is unloaded or unreachable, and (2) step-limit checkpointing and scheduled relay for long multi-step tasks."
---

# LocalMCP Cloud Continuity & Self-Bootstrap

Use these two workflows when running LocalMCP from a cloud AI chat client (such as Gemini Web/App) that supports one-off scheduled follow-up runs and connector `@` mentions.

## Workflow 1: Unloaded or Offline Connector Self-Bootstrap

Trigger this workflow when the user asks to work on their local machine (or continue a LocalMCP task) and LocalMCP tools are missing from the current turn, or when LocalMCP calls fail with a transport/tunnel outage.

1. **Connector not loaded (host online, no `@` mention in turn)**
   - Do **not** silently fall back to an isolated cloud sandbox or guess local file contents.
   - Schedule a single one-off follow-up run **1–2 minutes ahead** whose prompt starts with `@<ExactConnectorDisplayName>` (matching the user's configured LocalMCP connector name) and carries the exact user objective and target path/command.
   - Tell the user briefly that the connector was not mounted in this turn and an automatic reconnect run has been scheduled.

2. **Host or tunnel offline (502/503, connection refused, timeout, or host asleep)**
   - Distinguish a missing connector from an offline host/tunnel.
   - Allow at most **1–2 automatic retry hops** (e.g., 2 minutes then 5 minutes) carrying the retry count (`retry: 1/2`, `retry: 2/2`).
   - If the host or tunnel is still unreachable after the retry cap, **stop scheduling further retries** and inform the user so they can wake the machine or restart LocalMCP.

## Workflow 2: Step-Limit Checkpoint & Relay

Trigger this workflow during an unfinished multi-step LocalMCP task when the client warns that only a few tool/model calls remain in the current turn (typically 3–5 calls left).

1. **Immediate freeze**
   - Stop starting new business operations, searches, builds, or edits immediately upon receiving a low-step warning.

2. **Persist state based on remaining budget**
   - **If `>= 3` calls remain**: write a compact checkpoint file `.localmcp-checkpoint.md` in the active workspace directory containing:
     - `Goal`: concrete final objective
     - `Completed`: verified finished steps and key artifact paths/commits
     - `Remaining`: exact next step to execute first
     - `Relay`: `hop: <N>/3` (incremented on each relay)
   - **If `<= 2` calls remain**: skip writing the checkpoint file and embed the compact state summary (Goal / Completed / Next Step / `hop: <N>/3`) directly inside the scheduled continuation prompt.

3. **Metered & long-running process hygiene**
   - Before yielding, stop or cleanly park any high-cost, metered, or interactive foreground processes you started that would burn quota or hang while waiting for the next hop; leave intentional daemon/background jobs running and record their PID/log path in the checkpoint.

4. **Schedule continuation & enforce guardrails**
   - Schedule a single one-off follow-up run **1–2 minutes ahead** starting with `@<ExactConnectorDisplayName>` instructing the next turn to read `.localmcp-checkpoint.md` (or the inline summary), resume from the next step, and delete `.localmcp-checkpoint.md` upon completion.
   - **Hard cap**: default maximum **3 relay hops** (`hop: 3/3`).
   - **No-progress stop**: if a relay hop makes no verifiable progress (same blocker or repeating error), stop relaying and report the blocker clearly to the user.
