# Local Agent runtime

Both CLI and Desktop connect through the public client. The App Server owns identity partitions, relay, worker recovery and all local storage. Keep Electron imports and browser globals outside this package.

- `@repo/agent-runtime` is the single Turn/Step/Call/Interaction kernel shared with
  Cloud. `src/runtime/` supplies only local journal, workspace, relay, plugin
  and execution adapters; it must not define a second loop, local Call state
  machine, input queue, prompt/tool protocol or approval policy.
- A parked Turn with an attached workspace keeps its live owner, process handles and journal subscription. A replacement attempt restores the durable boundary and opens fresh handles.
- Reuse the shared product tool manifests used by Cloud. Keep UI components in clients.
  Local assembles its own implementation port (including cloud-backed media
  execution and local verified-file persistence) but must preserve the same tool
  names, schemas, deferred `tool_search` exposure, approvals, progress, terminal
  outcomes and user interaction. Adding a Cloud product tool requires the Local
  adapter and a parity regression test in the same change; do not ship a silent
  local omission or a Local-only substitute contract.
- Local reference-guided generation must accept the same uploaded image, video
  and audio media as Cloud. Resolve handles only inside the selected workspace or
  thread attachment root, validate regular files and MIME types, then pass bytes
  through the injected media port; never teach the shared Runtime about Electron
  paths or platform configuration.
- Persist local history atomically outside workspaces. Managed shell/file
  execution uses Seatbelt; `full-access` follows the shared
  disabled profile and launches natively as the current user. Both paths retain
  process ownership and clean descendants on cancellation or parent death. Linux
  and Windows refuse local execution.

Run `just test shared/local-agent-runtime` and `just test client` on macOS.
