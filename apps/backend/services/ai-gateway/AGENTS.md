# AI Gateway service

AI Gateway is the platform's dependency-free AI provider control plane and the only
outbound AI provider data plane. It owns provider configuration and secrets,
provider protocol adaptation, usage facts, and quota admission/settlement.

## Boundaries

- AI Gateway never calls another product or platform service. Callers supply trusted
  opaque user, tenant, workspace and product attribution after authenticating
  their own resources.
- AI Gateway is the only service allowed to possess usable external provider
  credentials or call configured provider base URLs.
- Runtime retains Turn/Step, prompt, tool, retry and recovery ownership. AI Gateway
  admits and executes one physical provider attempt; it never owns an agent loop.
- Quota admission is fail closed. A captured provider attempt is never released
  merely because the caller disconnected or exact usage was unavailable.
- Provider response bodies and SSE events are forwarded without inventing a
  second model protocol. Protocol-specific normalization belongs at this edge.

Follow the parent backend rules and `docs/ADR/identity-and-configuration.md`.
