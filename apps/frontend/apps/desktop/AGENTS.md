# Desktop host

Desktop is the Electron host for the existing Platform, not a second UI or
Federation remote. Browser product UI remains in Platform/Chat.

- Release packaging embeds Platform and MFE assets behind the privileged
  `app://platform` origin and proxies only same-origin `/api/*` to the pinned
  Gateway. Expose no general Node, HTTP or filesystem capability to renderers.
- Validate every IPC sender, frame/origin and payload. Only the native directory
  picker grants a workspace. Provider credentials, cloud conversations and Storage
  uploads remain in their platform owners.
- `@repo/agent-runtime` is the single Turn/Step/Call/Interaction kernel shared with
  Cloud. `electron/runtime/` supplies only local journal, workspace, relay, plugin
  and execution adapters; it must not define a second loop, local Call state
  machine, input queue, prompt/tool protocol or approval policy.
- A parked Turn with an attached workspace keeps its live owner, process handles and journal subscription. A replacement attempt restores the durable boundary and opens fresh handles.
- Reuse the shared product tool manifests and Chat components used by Cloud.
  Desktop assembles its own implementation port (including cloud-backed media
  execution and local verified-file persistence) but must preserve the same tool
  names, schemas, deferred `tool_search` exposure, approvals, progress, terminal
  outcomes and user interaction. Adding a Cloud product tool requires the Desktop
  adapter and a parity regression test in the same change; do not ship a silent
  local omission or a Desktop-only substitute contract.
- Local reference-guided generation must accept the same uploaded image, video
  and audio media as Cloud. Resolve handles only inside the selected workspace or
  thread attachment root, validate regular files and MIME types, then pass bytes
  through the injected media port; never teach the shared Runtime about Electron
  paths or platform configuration.
- Only an authorized native directory selection may import a plugin. Resolve
  personal installs under authenticated identity scope and pass platform choices
  to Admin.
- Persist local history atomically outside workspaces. Managed shell/file
  execution uses Seatbelt; `full-access` follows the shared Codex-compatible
  disabled profile and launches natively as the current user. Both paths retain
  process ownership and clean descendants on cancellation or parent death. Linux
  and Windows refuse local execution.

Run `just test frontend/desktop`, `just build desktop`, `just app` and
`just desktop-package` as affected. Native integration requires macOS; development
builds do not prove signing, notarization or production model connectivity.
