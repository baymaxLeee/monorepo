import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

import cli from "../binary.cjs";
import { publishReport, syncReport, type ReportHost } from "../lark.js";
import { stageReport } from "../report.js";

const rootToken = "IZoQwZYnbi3rFAknvEMcW09JnCb";
const args = { date: "2026-12-21", environment: "staging-en" };
const name = "screenshot-89504e47-0000-4000-8000-000000000001.png";
const image = "![Enabled <A> & B](../screenshots/" + name + ")";
const markdown = "# 漏翻\n\n**[P1] 任务**\n\n<test> & text\n" + image;
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ0cAAAAASUVORK5CYII=",
  "base64",
);
const signal = new AbortController().signal;
const host: ReportHost = {
  binary: cli.path,
  identity: { as: "bot", appId: "test", appSecret: "dummy" },
  read: async (path) => {
    if (path === "reports/i18n-2026-12-21-staging-en.md") return Buffer.from(markdown);
    if (path === "screenshots/" + name) return png;
    throw new Error("Unexpected read");
  },
};
async function directory(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "report-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("the pinned CLI parses the staged XML and plans an embedded PNG with isolated, offline bot credentials", async (t) => {
  const cwd = await directory(t);
  const report = await stageReport(args, host.read, cwd, signal);
  const xml = await readFile(join(cwd, "report.xml"), "utf8");
  assert.match(xml, /<h1>漏翻<\/h1>.*<b>\[P1\] 任务<\/b>.*&lt;test&gt; &amp; text/u);
  assert.ok(xml.includes('caption="Enabled &lt;A&gt; &amp; B"'));
  assert.deepEqual(await readFile(join(cwd, name)), png);
  const env = {
    HOME: cwd,
    LARKSUITE_CLI_CONFIG_DIR: join(cwd, "config"),
    LARKSUITE_CLI_APP_ID: "dry-run",
    LARKSUITE_CLI_TENANT_ACCESS_TOKEN: "dry-run",
    LARKSUITE_CLI_BRAND: "feishu",
    LARKSUITE_CLI_NO_UPDATE_NOTIFIER: "1",
    LARKSUITE_CLI_NO_SKILLS_NOTIFIER: "1",
  };
  const execute = promisify(execFileCallback);
  const { stdout } = await execute(
    cli.path,
    [
      "docs",
      "+create",
      "--parent-token",
      rootToken,
      "--title",
      report.title,
      "--doc-format",
      "xml",
      "--content",
      "@./report.xml",
      "--as",
      "bot",
      "--dry-run",
    ],
    { cwd, env },
  );
  assert.equal(JSON.parse(stdout).dry_run, true);
  assert.ok(stdout.includes(rootToken));
  assert.match(stdout, /upload/iu);
});

test("cloud and local reports use the current Beijing time, not the audit date or the host timezone", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-26T06:00:00Z") });
  const dir = await directory(t);
  const report = await stageReport(args, host.read, dir, signal);
  assert.equal(report.title, "豆包工作国际化巡检日报-2026-12-26 14:00:00");
  const xml = await readFile(join(dir, "report.xml"), "utf8");
  assert.ok(xml.includes(args.environment) && xml.includes(args.date));
  t.mock.timers.setTime(Date.parse("2026-12-31T16:00:01Z"));
  const next = await stageReport(args, host.read, await directory(t), signal);
  assert.equal(next.title, "豆包工作国际化巡检日报-2027-01-01 00:00:01");
});

test("same-second publications get independent direct children and only read back their own document", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-26T06:00:00Z") });
  const dir = await directory(t);
  const report = await stageReport(args, host.read, dir, signal);
  const content = (await readFile(join(dir, "report.xml"), "utf8")).replace(
    'path="@./' + name + '"',
    'name="' + name + '" src="imageToken"',
  );
  const writes: string[][] = [];
  const reads: string[] = [];
  async function run(argv: string[]) {
    const id = "doc" + writes.length;
    switch (argv[1]) {
      case "+node-get":
        if (argv[3] === rootToken) return { space_id: "123", node_token: rootToken, obj_token: "rootDoc" };
        assert.equal(argv[3], id);
        return {
          title: report.title,
          obj_type: "docx",
          obj_token: id,
          parent_node_token: rootToken,
          node_type: "origin",
        };
      case "+create": {
        writes.push(argv);
        const created = "doc" + writes.length;
        return { document: { document_id: created, url: "https://sample.feishu.cn/docx/" + created } };
      }
      case "+fetch":
        reads.push(argv[3]!);
        return { document: { content } };
      default:
        return assert.fail("Never list, reuse or update another session's report");
    }
  }
  for (const id of ["doc1", "doc2"]) {
    assert.deepEqual(await syncReport(run, report), {
      verified: true,
      url: "https://sample.feishu.cn/docx/" + id,
      screenshots: 1,
    });
  }
  assert.deepEqual(reads, ["doc1", "doc2"]);
  assert.equal(writes.length, 2);
  for (const argv of writes) {
    assert.deepEqual(argv.slice(0, 6), ["docs", "+create", "--parent-token", rootToken, "--title", report.title]);
  }
});

test("rejects a wrong parent, shortcut, mismatched record or missing image without a second write", async (t) => {
  const report = await stageReport(args, host.read, await directory(t), signal);
  const child = {
    title: report.title,
    obj_type: "docx",
    obj_token: "child",
    parent_node_token: rootToken,
    node_type: "origin",
  };
  const record = "<h2>" + report.marker + "</h2>";
  for (const [node, content] of [
    [{ ...child, parent_node_token: "other" }, null],
    [{ ...child, node_type: "shortcut" }, null],
    [{ ...child, obj_token: "rootDoc" }, null],
    [{ ...child, title: "another" }, null],
    [child, record + record],
    [child, "<h2>巡检记录 0000000000000000</h2>"],
    [child, record + '<img name="' + name + '" src=""/>'],
  ] as const) {
    const calls: string[] = [];
    await assert.rejects(
      syncReport(async (argv) => {
        calls.push(argv[1]!);
        if (argv[1] === "+node-get" && argv[3] === rootToken)
          return { space_id: "123", node_token: rootToken, obj_token: "rootDoc" };
        if (argv[1] === "+create")
          return { document: { document_id: "child", url: "https://sample.feishu.cn/docx/child" } };
        if (argv[1] === "+node-get") return node;
        if (argv[1] === "+fetch") return { document: { content } };
        return assert.fail("Unexpected command");
      }, report),
      /verify|verified/u,
    );
    assert.deepEqual(calls, ["+node-get", "+create", "+node-get", ...(content === null ? [] : ["+fetch"])]);
  }
});

test("refuses missing grants, mismatched destinations, unsupported inputs and cancellation before file access", async () => {
  const denied = { ...host, read: async () => assert.fail("Unexpected file read") };
  await assert.rejects(publishReport(args, undefined, signal), /not configured/u);
  await assert.rejects(publishReport({ ...args, parentToken: "other" }, denied, signal), /parentToken/u);
  await assert.rejects(publishReport({ ...args, title: "forged" }, denied, signal), /title/u);
  await assert.rejects(publishReport({ ...args, environment: "../secret" }, denied, signal), /environment/u);
  await assert.rejects(publishReport({ ...args, command: "auth" }, denied, signal), /command/u);
  await assert.rejects(publishReport(args, denied, AbortSignal.abort()), /abort/iu);
});

test("bad image paths and missing evidence never invoke the CLI", async (t) => {
  for (const issue of [
    "![x](../../private.png)",
    "![x](https://example.com/file.png)",
    '<img path="@./secret"/>',
    image,
  ]) {
    const cwd = await directory(t);
    const paths: string[] = [];
    await assert.rejects(
      stageReport(
        args,
        async (path) => {
          paths.push(path);
          return path.endsWith(".md") ? Buffer.from(issue) : null;
        },
        cwd,
        signal,
      ),
      /screenshot|PNG/u,
    );
    assert.deepEqual(await readdir(cwd), []);
    assert.ok(paths.every((path) => path.startsWith("reports/") || path === "screenshots/" + name));
  }
});

test("one Feishu exchange per report, with only the temporary token passed to bot commands", async (t) => {
  const dir = await directory(t);
  const binary = join(dir, "fake-cli");
  const calls = join(dir, "calls");
  const auth = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal");
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    assert.deepEqual(JSON.parse(String(init.body)), { app_id: "test", app_secret: "dummy" });
    return Response.json({ code: 0, tenant_access_token: "short-lived" });
  });
  await writeFile(
    binary,
    `#!/bin/sh
set -e
test "$LARKSUITE_CLI_APP_ID" = test
test "$LARKSUITE_CLI_TENANT_ACCESS_TOKEN" = short-lived
test -z "$LARKSUITE_CLI_APP_SECRET$RUNTIME_I18N_APP_SECRET"
echo "$2" >> "${calls}"
case "$2" in
  +node-get) test "$4" = "${rootToken}"; echo '{"ok":true,"data":{"space_id":"123","node_token":"${rootToken}","obj_token":"rootDoc"}}' ;;
  +create) test "$4" = "${rootToken}"; echo "$LARKSUITE_CLI_TENANT_ACCESS_TOKEN" >&2; exit 1 ;;
  *) echo "$LARKSUITE_CLI_TENANT_ACCESS_TOKEN" >&2; exit 1 ;;
esac
`,
    { mode: 0o700 },
  );
  await assert.rejects(
    publishReport(args, { ...host, binary }, signal),
    (error) => error instanceof Error && /create/u.test(error.message) && !error.message.includes("short-lived"),
  );
  assert.equal(auth.mock.callCount(), 1);
  assert.equal(await readFile(calls, "utf8"), "+node-get\n+create\n");
});

test("a denied token exchange stops before running the CLI and keeps Feishu diagnostics private", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ code: 10014, msg: "sensitive-detail" }));
  await assert.rejects(
    publishReport(args, { ...host, binary: "/invalid" }, signal),
    (error) =>
      error instanceof Error && /authentication/u.test(error.message) && !error.message.includes("sensitive-detail"),
  );
});

test("a partial Feishu write reports the missing media scope without replaying the report", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ code: 0, tenant_access_token: "dummy" }));
  const dir = await directory(t);
  const binary = join(dir, "fake-cli");
  const calls = join(dir, "calls");
  await writeFile(
    binary,
    `#!/bin/sh
echo "$2" >> "${calls}"
case "$2" in
  +node-get) echo '{"ok":true,"data":{"space_id":"123","node_token":"${rootToken}","obj_token":"rootDoc"}}' ;;
  +create)
    echo '{"ok":false,"data":{"result":"success","local_resource_failures":[{"kind":"image","status":"upload_failed","error":{"code":99991672,"message":"sensitive-detail"}}]}}'
    exit 1 ;;
esac
`,
    { mode: 0o700 },
  );
  await assert.rejects(
    publishReport(args, { ...host, binary }, signal),
    (error) =>
      error instanceof Error &&
      /docs:document.media:upload/u.test(error.message) &&
      !error.message.includes("sensitive-detail"),
  );
  assert.equal(await readFile(calls, "utf8"), "+node-get\n+create\n");
});

test("an interrupted bot command is stopped, its private working copy removed and diagnostics kept out of results", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ code: 0, tenant_access_token: "dummy" }));
  const dir = await directory(t);
  const binary = join(dir, "fake-cli");
  const marker = join(dir, "cwd");
  await writeFile(
    binary,
    '#!/bin/sh\npwd > "' + marker + '"\necho "$LARKSUITE_CLI_TENANT_ACCESS_TOKEN" >&2\nexit 1\n',
    {
      mode: 0o700,
    },
  );
  await assert.rejects(
    publishReport(args, { ...host, binary }, signal),
    (error) => error instanceof Error && /node-get/u.test(error.message) && !error.message.includes("dummy"),
  );
  await assert.rejects(readdir((await readFile(marker, "utf8")).trim()), { code: "ENOENT" });
  await rm(marker);
  await writeFile(binary, '#!/bin/sh\npwd > "' + marker + '"\nexec /bin/sleep 30\n');
  const abort = new AbortController();
  const active = publishReport(args, { ...host, binary }, abort.signal);
  for (let n = 0; n < 100 && !(await readdir(dir)).includes("cwd"); n++) await delay(10);
  abort.abort();
  await assert.rejects(active, /abort/iu);
  await assert.rejects(readdir((await readFile(marker, "utf8")).trim()), { code: "ENOENT" });
});
