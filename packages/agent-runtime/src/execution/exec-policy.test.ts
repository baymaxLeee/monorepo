import assert from "node:assert/strict";
import test from "node:test";

import { canonicalizeShellCommand, ExecPolicy } from "./exec-policy.js";
import { compilePermissionProfile, type PermissionProfile } from "./permissions.js";

const workspace = compilePermissionProfile(":workspace", { workspaceRoot: "/workspace" }).profile;
const fullAccess = compilePermissionProfile(":danger-full-access", { workspaceRoot: "/workspace" }).profile;

/** Behavioral ports from Codex `core/src/exec_policy_tests.rs` and
 * `core/tests/suite/exec_policy.rs`. The product-level `full-access` cases
 * intentionally differ from Codex `Never`: review heuristics are admitted,
 * while explicit owner/admin `forbidden` rules remain terminal. */

test("shell lowering evaluates canonical argv segments instead of raw command substrings", () => {
  assert.deepEqual(canonicalizeShellCommand(`printf '%s\\n' "curl is text" && git status --short`), {
    argv: ["/bin/bash", "--noprofile", "--norc", "-c", `printf '%s\\n' "curl is text" && git status --short`],
    commands: [
      ["printf", "%s\\n", "curl is text"],
      ["git", "status", "--short"],
    ],
    analyzable: true,
  });
  assert.equal(canonicalizeShellCommand("printf '%s' \"$(id)\"").analyzable, false);
});

test("nested shells are classified recursively while heredoc bodies remain data", () => {
  assert.deepEqual(canonicalizeShellCommand("bash -lc 'deploy prod'").commands, [
    ["bash", "-lc", "deploy prod"],
    ["deploy", "prod"],
  ]);

  const heredoc = canonicalizeShellCommand("cat <<'EOF'\nrm -rf should-not-be-classified\nEOF");
  assert.deepEqual(heredoc.commands, [["cat", "<<EOF"]]);
  assert.equal(heredoc.analyzable, false);
});

test("prefix rules match whole argv tokens and reject dangerously broad reusable allows", () => {
  const policy = new ExecPolicy([{ prefix: ["git", "status"], decision: "allow" }]);
  assert.equal(policy.evaluateCommand(["git", "status", "--short"]).decision, "allow");
  assert.equal(policy.evaluateCommand(["git", "statusx"]).matchedRule, null);
  assert.throws(() => new ExecPolicy([{ prefix: ["git"], decision: "allow" }]), /too broad/);
  assert.throws(() => new ExecPolicy([{ prefix: ["bash", "-c"], decision: "allow" }]), /too broad/);
});

test("authorization modes derive approval behavior without changing explicit hard denials", () => {
  const policy = new ExecPolicy([{ prefix: ["deploy", "prod"], decision: "forbidden", reason: "owner policy" }]);
  assert.deepEqual(
    policy.requirement({
      command: "rg TODO src",
      authorizationMode: "ask-for-approval",
      permissionProfile: workspace,
      sandboxPermissions: "use_default",
    }),
    { type: "skip", bypassSandbox: false, reason: null },
  );
  assert.equal(
    policy.requirement({
      command: "rm -rf build",
      authorizationMode: "ask-for-approval",
      permissionProfile: workspace,
      sandboxPermissions: "use_default",
    }).type,
    "needs-human-approval",
  );
  assert.deepEqual(
    policy.requirement({
      command: "deploy prod",
      authorizationMode: "full-access",
      permissionProfile: fullAccess,
      sandboxPermissions: "use_default",
    }),
    { type: "forbidden", reason: "owner policy" },
  );
});

test("nested shells and sandbox escalation cannot bypass explicit forbidden rules", () => {
  const policy = new ExecPolicy([{ prefix: ["deploy", "prod"], decision: "forbidden", reason: "owner policy" }]);
  for (const [command, sandboxPermissions] of [
    ["bash -lc 'deploy prod'", "use_default"],
    ["deploy prod", "require_escalated"],
  ] as const) {
    assert.deepEqual(
      policy.requirement({
        command,
        authorizationMode: "risk-based-approval",
        permissionProfile: workspace,
        sandboxPermissions,
      }),
      { type: "forbidden", reason: "owner policy" },
    );
  }
});

test("risk-based approval delegates reviewable rules but keeps dangerous commands human-only", () => {
  const policy = new ExecPolicy([{ prefix: ["publish", "release"], decision: "prompt" }]);
  assert.equal(
    policy.requirement({
      command: "publish release",
      authorizationMode: "risk-based-approval",
      permissionProfile: workspace,
      sandboxPermissions: "use_default",
    }).type,
    "needs-approval",
  );
  assert.equal(
    policy.requirement({
      command: "rm -rf build",
      authorizationMode: "risk-based-approval",
      permissionProfile: workspace,
      sandboxPermissions: "use_default",
    }).type,
    "needs-human-approval",
  );
  assert.equal(
    policy.requirement({
      command: "rm -rf build",
      authorizationMode: "risk-based-approval",
      permissionProfile: workspace,
      sandboxPermissions: "require_escalated",
    }).type,
    "needs-human-approval",
  );
});

test("explicit policy matches take precedence over dangerous-command heuristics", () => {
  const policy = new ExecPolicy([
    { prefix: ["rm", "-f", "recording.mp4"], decision: "prompt", reason: "review exact deletion" },
  ]);
  assert.deepEqual(
    policy.requirement({
      command: "rm -f recording.mp4",
      authorizationMode: "risk-based-approval",
      permissionProfile: workspace,
      sandboxPermissions: "use_default",
    }),
    { type: "needs-approval", reason: "review exact deletion" },
  );
});

test("dangerous wrappers remain human-only before execution in interactive modes", () => {
  const policy = new ExecPolicy();
  for (const command of [
    'for target in build; do rm -rf "$target"; done',
    "env env env env env env env env env rm -rf build",
    "bash -lc 'sudo env TARGET=build rm --force -- build'",
    "printf '%s\\n' \"$(rm -rf build)\"",
  ]) {
    for (const authorizationMode of ["ask-for-approval", "risk-based-approval"] as const) {
      assert.equal(
        policy.requirement({
          command,
          authorizationMode,
          permissionProfile: workspace,
          sandboxPermissions: "use_default",
        }).type,
        "needs-human-approval",
        `${authorizationMode}: ${command}`,
      );
    }
  }
});

test("full access admits forced deletion, including Codex-recognized wrappers", () => {
  const policy = new ExecPolicy();
  for (const command of [
    "rm -rf build",
    "/bin/rm --force build",
    "sudo rm -rf build",
    "env TARGET=build rm -rf build",
    "bash -lc 'rm -rf build'",
    "trap 'rm -rf build' EXIT",
    `printf '%s\\n' "$(rm -rf build)"`,
  ]) {
    assert.deepEqual(
      policy.requirement({
        command,
        authorizationMode: "full-access",
        permissionProfile: fullAccess,
        sandboxPermissions: "use_default",
      }),
      { type: "skip", bypassSandbox: false, reason: null },
      command,
    );
  }
});

test("explicit allow cannot bypass sandbox while the profile contains denied reads", () => {
  const denyRead: PermissionProfile = {
    type: "managed",
    fileSystem: {
      type: "restricted",
      entries: [
        { path: "/", access: "read" },
        { path: "/workspace", access: "write" },
        { path: "/private", access: "deny" },
      ],
    },
    network: { type: "restricted" },
  };
  const requirement = new ExecPolicy([
    { prefix: ["tool", "inspect"], decision: "allow", bypassSandbox: true },
  ]).requirement({
    command: "tool inspect item",
    authorizationMode: "ask-for-approval",
    permissionProfile: denyRead,
    sandboxPermissions: "use_default",
  });
  assert.deepEqual(requirement, { type: "skip", bypassSandbox: false, reason: null });
});

test("heredocs and partially allowed compound commands stay inside the sandbox", () => {
  const policy = new ExecPolicy([
    { prefix: ["python3", "-m", "site"], decision: "allow", bypassSandbox: true },
    { prefix: ["git", "status"], decision: "allow", bypassSandbox: true },
    { prefix: ["tool", "inspect"], decision: "allow", bypassSandbox: true },
  ]);
  assert.deepEqual(
    policy.requirement({
      command: "python3 -m site <<'PY'\nprint('hello')\nPY",
      authorizationMode: "ask-for-approval",
      permissionProfile: workspace,
      sandboxPermissions: "use_default",
    }),
    { type: "skip", bypassSandbox: false, reason: null },
  );
  assert.deepEqual(
    policy.requirement({
      command: "git status --short && printf done",
      authorizationMode: "ask-for-approval",
      permissionProfile: workspace,
      sandboxPermissions: "use_default",
    }),
    { type: "skip", bypassSandbox: false, reason: null },
  );
  assert.deepEqual(
    policy.requirement({
      command: "git status --short && tool inspect item",
      authorizationMode: "ask-for-approval",
      permissionProfile: workspace,
      sandboxPermissions: "use_default",
    }),
    { type: "skip", bypassSandbox: true, reason: null },
  );
});

test("heredoc payloads and empty shell scripts do not create false dangerous-command reviews", () => {
  const policy = new ExecPolicy();
  for (const command of ["cat <<'EOF'\nrm -rf payload-text\nEOF", "  \n\t  "]) {
    assert.deepEqual(
      policy.requirement({
        command,
        authorizationMode: "ask-for-approval",
        permissionProfile: workspace,
        sandboxPermissions: "use_default",
      }),
      { type: "skip", bypassSandbox: false, reason: null },
    );
  }
});

test("sandbox expansion follows the selected product mode", () => {
  const policy = new ExecPolicy();
  assert.equal(
    policy.requirement({
      command: "curl https://api.example.com",
      authorizationMode: "ask-for-approval",
      permissionProfile: workspace,
      sandboxPermissions: "with_additional_permissions",
      additionalPermissions: { network: { enabled: true } },
    }).type,
    "needs-human-approval",
  );
  assert.equal(
    policy.requirement({
      command: "curl https://api.example.com",
      authorizationMode: "risk-based-approval",
      permissionProfile: workspace,
      sandboxPermissions: "with_additional_permissions",
      additionalPermissions: { network: { enabled: true } },
    }).type,
    "needs-approval",
  );
  assert.deepEqual(
    policy.requirement({
      command: "curl https://api.example.com",
      authorizationMode: "ask-for-approval",
      permissionProfile: workspace,
      sandboxPermissions: "with_additional_permissions",
    }),
    { type: "forbidden", reason: "with_additional_permissions requires additional_permissions" },
  );
  assert.deepEqual(
    policy.requirement({
      command: "curl https://api.example.com",
      authorizationMode: "ask-for-approval",
      permissionProfile: workspace,
      sandboxPermissions: "use_default",
      additionalPermissions: { network: { enabled: true } },
    }),
    { type: "forbidden", reason: "additional_permissions requires with_additional_permissions" },
  );
});
