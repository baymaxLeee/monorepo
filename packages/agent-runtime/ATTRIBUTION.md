# Runtime source attribution

Production code in `src/` contains adapted implementations and behavioral
ports derived from the following Apache-2.0 projects. The upstream source trees
are not vendored or executed by this package.

## Vercel Eve

- Source: <https://github.com/vercel/eve>
- Reviewed revision: `f96304c724dc9a86b0f3eeffe7ad97bfb17901c4`
- License: [LICENSE.eve](LICENSE.eve)
- Notice: [NOTICE.eve](NOTICE.eve)

Adapted areas include the Session event vocabulary, projection, cascade,
checked line commit, Call/Interaction facts and projection-first execution.
Adapted source files carry an Eve revision header where source structure was
ported directly.

## OpenAI Codex

- Source: <https://github.com/openai/codex>
- Reviewed revision: `1145028ae47e8119955323d38ce34122d418f951`
- License: [LICENSE.codex](LICENSE.codex)
- Notice: [NOTICE.codex](NOTICE.codex)

Behavioral ports include execution policy, permission profiles, approval and
sandbox-denial retry boundaries, cancellation, process ownership and context
budget behavior. Tests identify the corresponding Codex modules when a behavior
is characterized from upstream.
