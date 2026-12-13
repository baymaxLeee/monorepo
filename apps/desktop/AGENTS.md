# Desktop host

Desktop is the Electron host for the existing Platform, not a second UI or
Federation remote. Browser product UI remains in Platform/Chat.

- Release packaging embeds Platform and MFE assets behind the privileged
  `app://platform` origin and proxies only same-origin `/api/*` to the pinned
  Gateway. Expose no general Node, HTTP or filesystem capability to renderers.
- Validate every IPC sender, frame/origin and payload. Only the native directory
  picker grants a workspace. Provider credentials, cloud conversations and Storage
  uploads remain in their platform owners.
- Use the public client in `@repo/local-agent-runtime`. The service owns
  storage, execution, recovery and model requests. Never import the kernel in
  main, preload or renderers. Releasing a connection does not stop another client.
- Only an authorized native directory selection may import a plugin. Resolve
  personal installs under authenticated identity scope and pass platform choices
  to Admin.

Run `just test client/desktop`, `just build desktop`, `just app` and
`just desktop-package` as affected. Native integration requires macOS; development
builds do not prove signing, notarization or production model connectivity.
