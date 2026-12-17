import assert from "node:assert/strict";
import test from "node:test";

import { ExecPolicy } from "./exec-policy.js";
import { compileAuthorizationMode } from "./execution/policy/authorization-mode.js";
import { compilePermissionProfile, type PermissionProfile } from "./execution/policy/permissions.js";
import { canonicalizeShellCommand } from "./shell-command/bash.js";

const workspace = compilePermissionProfile(":workspace", { workspaceRoots: ["/workspace"] }).profile;
const fullAccess = compilePermissionProfile(":danger-full-access", { workspaceRoots: ["/workspace"] }).profile;

test("shell lowering evaluates canonical argv segments instead of raw command substrings", () => {
  assert.deepEqual(canonicalizeShellCommand(`printf '%s\\n' "curl is text" && git status --short`), {
    commands: [
      ["printf", "%s\\n", "curl is text"],
      ["git", "status", "--short"],
    ],
    analyzable: true,
    classificationComplete: true,
  });
  assert.equal(canonicalizeShellCommand("printf '%s' \"$(id)\"").analyzable, false);
});

test("literal argv keeps empty fields and cannot be inferred from shell expansion", () => {
  const policy = new ExecPolicy([{ prefix: ["printf"], decision: "allow", bypassSandbox: true }]);
  assert.deepEqual(canonicalizeShellCommand(`printf '' "" 'a'b "?"`).commands, [["printf", "", "", "ab", "?"]]);
  for (const command of [
    "printf *",
    "printf file?",
    "printf [ab]",
    "printf {left,right}",
    "printf =alias",
    "printf ~/dir",
    "printf a\\ b",
    "printf x & printf y",
    "printf x # note",
    "if printf x; then printf y; fi",
  ]) {
    assert.equal(policy.proposedAmendment(command), undefined, command);
    assert.equal(canonicalizeShellCommand(command).analyzable, false, command);
    const requirement = policy.requirement({ command, approvalPolicy: "on-request", permissionProfile: workspace });
    assert.ok(requirement.type !== "skip" || !requirement.bypassSandbox, command);
  }
  assert.equal(canonicalizeShellCommand(`printf '$HOME' "*"`).analyzable, true);
});

test("interpreter and package script prefixes cannot become reusable authority", () => {
  for (const prefix of [
    ["node", "-e"],
    ["/usr/bin/python3", "-c"],
    ["pnpm", "run"],
    ["/bin/dash"],
    ["pwsh", "-Command"],
  ]) {
    assert.throws(() => new ExecPolicy([{ prefix, decision: "allow" }]), /too broad/);
    assert.doesNotThrow(() => new ExecPolicy([{ prefix, decision: "forbidden" }]));
  }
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
      approvalPolicy: "on-request",
      permissionProfile: workspace,
    }),
    { type: "skip", bypassSandbox: false, reason: null },
  );
  assert.equal(
    policy.requirement({
      command: "rm -rf build",
      approvalPolicy: "on-request",
      permissionProfile: workspace,
    }).type,
    "needs-approval",
  );
  assert.deepEqual(
    policy.requirement({
      command: "deploy prod",
      approvalPolicy: "never",
      permissionProfile: fullAccess,
    }),
    { type: "forbidden", reason: "owner policy" },
  );
});

test("literal argv keeps empty fields and cannot be inferred from shell expansion", () => {
  const policy = new ExecPolicy([{ prefix: ["printf"], decision: "allow", bypassSandbox: true }]);
  assert.deepEqual(canonicalizeShellCommand(`printf '' "" 'a'b "?"`).commands, [["printf", "", "", "ab", "?"]]);
  for (const command of [
    "printf *",
    "printf file?",
    "printf [ab]",
    "printf {left,right}",
    "printf =alias",
    "printf ~/dir",
    "printf a\\ b",
    "printf x & printf y",
    "printf x # note",
    "if printf x; then printf y; fi",
  ]) {
    assert.equal(policy.proposedAmendment(command), undefined, command);
    assert.equal(canonicalizeShellCommand(command).analyzable, false, command);
    const requirement = policy.requirement({ command, approvalPolicy: "on-request", permissionProfile: workspace });
    assert.ok(requirement.type !== "skip" || !requirement.bypassSandbox, command);
  }
  assert.equal(canonicalizeShellCommand(`printf '$HOME' "*"`).analyzable, true);
});

test("interpreter and package script prefixes cannot become reusable authority", () => {
  for (const prefix of [
    ["node", "-e"],
    ["/usr/bin/python3", "-c"],
    ["pnpm", "run"],
    ["/bin/dash"],
    ["pwsh", "-Command"],
  ]) {
    assert.throws(() => new ExecPolicy([{ prefix, decision: "allow" }]), /too broad/);
    assert.doesNotThrow(() => new ExecPolicy([{ prefix, decision: "forbidden" }]));
  }
});

test("nested shells cannot bypass explicit forbidden rules", () => {
  const policy = new ExecPolicy([{ prefix: ["deploy", "prod"], decision: "forbidden", reason: "owner policy" }]);
  assert.deepEqual(
    policy.requirement({
      command: "bash -lc 'deploy prod'",
      approvalPolicy: "on-request",
      permissionProfile: workspace,
    }),
    { type: "forbidden", reason: "owner policy" },
  );
});

test("dynamic eval cannot bypass dangerous-command review", () => {
  const policy = new ExecPolicy();
  for (const command of ["eval 'rm -rf build'", "builtin eval 'rm -rf build'", "command -- eval 'rm -rf build'"]) {
    assert.equal(canonicalizeShellCommand(command).classificationComplete, false);
    assert.equal(
      policy.requirement({ command, approvalPolicy: "on-request", permissionProfile: workspace }).type,
      "needs-human-approval",
    );
    assert.equal(
      policy.requirement({ command, approvalPolicy: "never", permissionProfile: fullAccess }).type,
      "forbidden",
    );
  }
});

test("risk-based approval reviews both ordinary prompt rules and dangerous heuristics", () => {
  const policy = new ExecPolicy([{ prefix: ["publish", "release"], decision: "prompt" }]);
  assert.equal(
    policy.requirement({
      command: "publish release",
      approvalPolicy: "on-request",
      permissionProfile: workspace,
    }).type,
    "needs-approval",
  );
  assert.equal(
    policy.requirement({
      command: "rm -rf build",
      approvalPolicy: "on-request",
      permissionProfile: workspace,
    }).type,
    "needs-approval",
  );
});

test("explicit policy matches take precedence over dangerous-command heuristics", () => {
  const policy = new ExecPolicy([
    { prefix: ["rm", "-f", "recording.mp4"], decision: "prompt", reason: "review exact deletion" },
  ]);
  assert.deepEqual(
    policy.requirement({
      command: "rm -f recording.mp4",
      approvalPolicy: "on-request",
      permissionProfile: workspace,
    }),
    { type: "needs-approval", reason: "review exact deletion" },
  );
});

test("dangerous wrappers remain subject to review before execution", () => {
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
          approvalPolicy: compileAuthorizationMode(authorizationMode).approvalPolicy,
          permissionProfile: workspace,
        }).type,
        "needs-approval",
        `${authorizationMode}: ${command}`,
      );
    }
  }
});

test("an explicit review rule stays mandatory when interactive approval is disabled", () => {
  for (const decision of ["prompt", "prompt-user"] as const) {
    const policy = new ExecPolicy([{ prefix: ["deploy"], decision, reason: "release policy" }]);
    assert.deepEqual(
      policy.requirement({ command: "deploy prod", approvalPolicy: "never", permissionProfile: fullAccess }),
      { type: "forbidden", reason: "release policy" },
    );
  }
});

test("full access keeps hard denials terminal without prompting", () => {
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
    const requirement = policy.requirement({
      command,
      approvalPolicy: "never",
      permissionProfile: fullAccess,
    });
    assert.equal(requirement.type, "forbidden", command);
  }
});

test("forced deletion inside valid shell control flow remains a hard denial", () => {
  const command = "case x in x) rm -rf build;; esac";
  assert.equal(canonicalizeShellCommand(command).analyzable, false);
  assert.deepEqual(new ExecPolicy().requirement({ command, approvalPolicy: "never", permissionProfile: fullAccess }), {
    type: "forbidden",
    reason: "forced deletion requires explicit review",
  });
});

test("never rejects an explicit sandbox override even for a safe command with an approved prefix", () => {
  const command = "echo hi";
  const trusted = new ExecPolicy([{ prefix: ["echo", "hi"], decision: "allow", bypassSandbox: true }]);
  for (const policy of [new ExecPolicy(), trusted]) {
    for (const permissionProfile of [workspace, fullAccess]) {
      const request = { command, permissionProfile, approvalPolicy: "never" } as const;
      assert.equal(policy.requirement(request).type, "skip");
      assert.equal(policy.requirement({ ...request, sandboxPermissions: "use_default" }).type, "skip");
      const denied = policy.requirement({ ...request, sandboxPermissions: "require_escalated" });
      assert.equal(denied.type, "forbidden");
      assert.match(denied.reason, /never.*escalated/i);
    }
  }
});

test("ordinary compound bash runs with its current authority and escalation is a separate decision", () => {
  const policy = new ExecPolicy([{ prefix: ["printf"], decision: "allow", bypassSandbox: true }]);
  const screenshot = [
    "cd /workspace",
    'CH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"',
    '"$CH" --headless=new --user-data-dir="$PWD/profile" \\',
    '  --screenshot="$PWD/shot.png" "file://$PWD/preview.html" > chrome.log 2>&1',
    'echo "exit=$?"',
    "wc -l chrome.log; tail -30 chrome.log; ls -la .",
  ].join("\n");
  for (const command of [screenshot, "case x in x) printf safe;; esac"]) {
    for (const authorizationMode of ["ask-for-approval", "risk-based-approval", "full-access"] as const) {
      const permissionProfile = authorizationMode === "full-access" ? fullAccess : workspace;
      assert.deepEqual(
        policy.requirement({
          command,
          approvalPolicy: compileAuthorizationMode(authorizationMode).approvalPolicy,
          permissionProfile,
        }),
        {
          type: "skip",
          bypassSandbox: false,
          reason: null,
        },
      );
    }
    assert.equal(policy.proposedAmendment(command), undefined);
    assert.equal(
      policy.requirement({
        command,
        approvalPolicy: "on-request",
        permissionProfile: workspace,
        sandboxPermissions: "require_escalated",
      }).type,
      "needs-approval",
    );
  }
});

test("opaque shell evidence can restrict an invocation but cannot authorize extra permissions", () => {
  const request = { approvalPolicy: "on-request" as const, permissionProfile: workspace };
  const policy = new ExecPolicy([
    { prefix: ["printf"], decision: "allow", bypassSandbox: true },
    { prefix: ["publish"], decision: "forbidden", reason: "release freeze" },
  ]);
  assert.deepEqual(policy.requirement({ ...request, command: 'printf "$value"; publish' }), {
    type: "forbidden",
    reason: "release freeze",
  });
  assert.equal(policy.requirement({ ...request, command: '"$PROGRAM" release' }).type, "forbidden");
  const allowed = new ExecPolicy([{ prefix: ["printf"], decision: "allow", bypassSandbox: true }]);
  for (const command of ["LABEL=x printf ok", "printf ok > result", 'printf ok; "$PROGRAM"']) {
    assert.deepEqual(allowed.requirement({ ...request, command }), {
      type: "skip",
      bypassSandbox: false,
      reason: null,
    });
    assert.equal(allowed.proposedAmendment(command), undefined);
  }
  assert.equal(
    allowed.requirement({
      command: '"$PROGRAM" --force file',
      approvalPolicy: "never",
      permissionProfile: fullAccess,
    }).type,
    "forbidden",
  );
});

test("explicit allow selects approved-command execution even with mandatory denied reads", () => {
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
    network: { type: "managed", endpoints: [] },
  };
  const requirement = new ExecPolicy([
    { prefix: ["tool", "inspect"], decision: "allow", bypassSandbox: true },
  ]).requirement({
    command: "tool inspect item",
    approvalPolicy: "on-request",
    permissionProfile: denyRead,
  });
  assert.deepEqual(requirement, { type: "skip", bypassSandbox: true, reason: null });
});

test("execution rule proposals cover all command segments and cannot override configured rules", () => {
  const policy = new ExecPolicy();
  assert.deepEqual(policy.proposedAmendment("git fetch origin main", ["git", "fetch"]), { command: ["git", "fetch"] });
  assert.deepEqual(policy.proposedAmendment("git fetch origin main", ["git"]), {
    command: ["git", "fetch", "origin", "main"],
  });
  assert.deepEqual(
    policy.proposedAmendment("git fetch origin main; curl example.com", ["git", "fetch"], "require_escalated"),
    { command: ["git", "fetch", "origin", "main"] },
  );
  assert.equal(policy.proposedAmendment("git fetch $(echo origin)", ["git", "fetch"]), undefined);
  assert.deepEqual(policy.proposedAmendment("git fetch origin", ["curl"]), { command: ["git", "fetch", "origin"] });
  assert.equal(
    new ExecPolicy([{ prefix: ["git", "fetch"], decision: "forbidden" }]).proposedAmendment("git fetch origin", [
      "git",
      "fetch",
    ]),
    undefined,
  );
});

test("automatic rule proposals preserve the full argv and never bypass an explicit review rule", () => {
  const policy = new ExecPolicy();
  assert.deepEqual(policy.proposedAmendment("python3 -c 'print(123)'"), { command: ["python3", "-c", "print(123)"] });
  assert.deepEqual(policy.proposedAmendment("git status; rm -rf ./build"), { command: ["rm", "-rf", "./build"] });
  assert.equal(policy.proposedAmendment('touch "$TARGET"'), undefined);
  for (const decision of ["prompt", "prompt-user", "forbidden"] as const) {
    assert.equal(
      new ExecPolicy([{ prefix: ["git", "status"], decision }]).proposedAmendment("git status; rm -rf ./build"),
      undefined,
    );
  }
  const configured = new ExecPolicy([{ prefix: ["git", "status"], decision: "allow" }]);
  assert.deepEqual(configured.proposedAmendment("git status; rm -rf ./build"), { command: ["rm", "-rf", "./build"] });
  assert.equal(configured.proposedAmendment("git status; touch ./build"), undefined);
  const amendment = policy.proposedAmendment("python3 -c 'print(123)'")!;
  const amended = policy.withRules([{ prefix: amendment.command, decision: "allow", bypassSandbox: true }]);
  assert.equal(
    amended.requirement({
      command: "python3 -c 'print(123)'",
      approvalPolicy: "on-request",
      permissionProfile: workspace,
    }).type,
    "skip",
  );
  assert.equal(
    amended.requirement({
      command: "python3 -c 'print(456)'",
      sandboxPermissions: "require_escalated",
      approvalPolicy: "on-request",
      permissionProfile: workspace,
    }).type,
    "needs-approval",
  );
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
      approvalPolicy: "on-request",
      permissionProfile: workspace,
    }),
    { type: "skip", bypassSandbox: false, reason: null },
  );
  assert.deepEqual(
    policy.requirement({
      command: "git status --short && printf done",
      approvalPolicy: "on-request",
      permissionProfile: workspace,
    }),
    { type: "skip", bypassSandbox: false, reason: null },
  );
  assert.deepEqual(
    policy.requirement({
      command: "git status --short && tool inspect item",
      approvalPolicy: "on-request",
      permissionProfile: workspace,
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
        approvalPolicy: "on-request",
        permissionProfile: workspace,
      }),
      { type: "skip", bypassSandbox: false, reason: null },
    );
  }
});
