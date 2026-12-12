import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** apps/frontend absolute root — Tailwind's `@source` globs resolve against it. */
export const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const require = createRequire(import.meta.url);
export const swcTarget = require("../typescript-config.json").compilerOptions.target.toLowerCase();
const cssLoader = require.resolve("css-loader");
const styleLoader = require.resolve("style-loader");
const tailwindLoader = require.resolve("@tailwindcss/webpack");

/**
 * Shared TS/TSX rule via Rspack's native SWC loader.
 *
 * React Compiler runs inside `builtin:swc-loader` (Rust port, Rspack ≥ 2.1) —
 * no Babel pass. Every application targets React 19, whose native compiler
 * runtime means no compatibility package is required or federated.
 *
 * @param {{ reactCompiler?: boolean | Record<string, unknown> }} [opts]
 */
export function createSwcRule({ reactCompiler = false } = {}) {
  return {
    test: /\.(t|j)sx?$/,
    exclude: /node_modules/,
    loader: "builtin:swc-loader",
    options: {
      jsc: {
        target: swcTarget,
        parser: { syntax: "typescript", tsx: true },
        transform: {
          react: { runtime: "automatic" },
          ...(reactCompiler ? { reactCompiler } : {}),
        },
      },
    },
  };
}

/**
 * Host-only: Tailwind v4 via @tailwindcss/webpack (no postcss.config).
 * Remotes must NOT register this rule — they consume CSS from platform.
 */
export function createHostCssRule({ loader = "style-loader" } = {}) {
  return {
    test: /\.css$/,
    use: [
      loader === "style-loader" ? styleLoader : loader,
      {
        loader: cssLoader,
        options: { importLoaders: 1 },
      },
      {
        loader: tailwindLoader,
        options: { base: frontendRoot },
      },
    ],
    type: "javascript/auto",
  };
}

/**
 * Remote-owned CSS support for lazy component chunks and colocated CSS Modules.
 * Do not run Tailwind here; remotes consume the host theme entry.
 */
export function createRemoteCssRule({ loader = "style-loader" } = {}) {
  return {
    test: /\.css$/,
    use: [
      loader === "style-loader" ? styleLoader : loader,
      {
        loader: cssLoader,
        options: { importLoaders: 0, modules: { auto: true, namedExport: false } },
      },
    ],
    type: "javascript/auto",
  };
}

/** App-local `@` alias. Workspace packages resolve by their pnpm package names. */
export function createAppResolveAlias(appDir) {
  return {
    "@": path.resolve(appDir, "src"),
    // pdfjs-dist's default build/pdf.mjs declares an internal
    // `__webpack_exports__`, which Rspack can shadow when wrapping the module.
    // The minified ESM build does not contain that internal webpack export var.
    "pdfjs-dist$": "pdfjs-dist/build/pdf.min.mjs",
  };
}

/**
 * Keep the development overlay for actionable runtime failures while ignoring
 * the browser's non-fatal ResizeObserver delivery diagnostics. This callback is
 * serialized into the dev-server client, so it must remain self-contained.
 */
export function shouldShowRuntimeError(error) {
  const message = typeof error === "string" ? error : error?.message;
  return !/ResizeObserver loop (?:limit exceeded|completed with undelivered notifications)\.?/.test(message ?? "");
}
