# Design system

Read root [DESIGN.md](../../../../DESIGN.md) before changing primitives, theme,
layout, forms or overlays. It is the UI contract; this package owns its reusable
implementation.

- `src/styles.css` is the single Tailwind v4 theme and global style entry loaded by
  Platform. Keep app/capability selectors and component-owned CSS out of it. Add a
  new UI package to its `@source` inputs when required.
- Align the TSX files in `src/shadcn/` with the official Base Nova component
  structure, default props, Tailwind classes, and interaction behavior. Apply the
  repository's normal lint and formatting rules when importing or updating them.
  Keep local controls in `src/controls/` and shared portal integration in
  `src/overlays/`. Business code imports public `@repo/design-system` entries.
- Use root `just ui-add <component...>` to add Base Nova components with the
  [official shadcn CLI](https://ui.shadcn.com/docs/cli#add). Use `--dry-run`
  to list affected files and dependencies. For an existing component, run
  `just ui-add accordion --view accordion.tsx` to see the source generated for
  this package, or `just ui-add accordion --diff accordion.tsx` to compare it
  with the local file. Use `--overwrite` when applying a reviewed update.
  Check the corresponding public export and its integration tests after updating.
- Keep Base Nova defaults and the Base UI `render={<Element />}` contract.
  Compose repository-wide accessibility and portal behavior through the package's
  public exports. Product layout, state presentation and interaction defaults
  belong to the consuming app or capability package and its tests. Adapt the
  component at the call site using existing props, composition or scoped styles.
  Change shared primitive APIs, component defaults or global styles for a product
  requirement only when the user explicitly requests a design-system change.
- Modal and popup primitives use the existing portal-layer implementation and the
  overlay contract in `DESIGN.md`. Do not expose business z-index tables or pass
  numeric layering through component trees.
- Standard forms use React Hook Form, Zod and the existing Field composition.
  Shared page structure uses the exported Page primitives.
- This `ui` package may depend only on `ui` and `util` packages. It must not import
  API, runtime or application state.

Run the package typecheck/tests, affected consumer typechecks and the Platform
build when public exports, theme scanning, CSS or overlay behavior changes.
