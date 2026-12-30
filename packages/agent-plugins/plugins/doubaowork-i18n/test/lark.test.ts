import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { nativeCli, readBuiltin } from "@repo/agent-plugins/package";

test("the Feishu guide runs in Bash and plans one child document with its local PNG offline", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "report-test-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const source = readBuiltin("doubaowork-i18n");
  const cli = nativeCli(source.clis![0]!);
  const guide = source.skills![0]!.files!.find((f) => f.path === "references/feishu.md")!.content;
  const commands = guide.split("\n").filter((line) => line.startsWith("lark-cli docs +create "));
  assert.equal(commands.length, 1);
  const command = commands[0]!;
  assert.match(command, / --as user --dry-run$/u);
  const image = guide.match(/^!\[.+?\]\(@\.\/screenshots\/(screenshot-[0-9a-f-]+\.png)\)$/mu)!;
  await mkdir(join(cwd, "screenshots"));
  await writeFile(
    join(cwd, "screenshots", image[1]!),
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ0cAAAAASUVORK5CYII=",
      "base64",
    ),
  );
  await writeFile(join(cwd, "draft.md"), "# 漏翻\n\n**[P1] 任务**\n\n" + image[0] + "\n");
  const { stdout } = await promisify(execFile)("/bin/bash", ["--noprofile", "--norc", "-c", command], {
    cwd,
    env: {
      PATH: dirname(cli.path) + ":/usr/bin:/bin",
      HOME: cwd,
      LARKSUITE_CLI_CONFIG_DIR: join(cwd, "config"),
      LARKSUITE_CLI_APP_ID: "dry-run",
      LARKSUITE_CLI_USER_ACCESS_TOKEN: "dry-run",
      LARKSUITE_CLI_BRAND: "feishu",
      LARKSUITE_CLI_NO_UPDATE_NOTIFIER: "1",
      LARKSUITE_CLI_NO_SKILLS_NOTIFIER: "1",
    },
  });
  const result = JSON.parse(stdout);
  assert.partialDeepStrictEqual(result, { ok: true, dry_run: true, identity: "user" });
  const api = result.data.api;
  const { body } = api[0];
  assert.equal(body.parent_token, "IZoQwZYnbi3rFAknvEMcW09JnCb");
  assert.equal(body.format, "markdown");
  assert.match(body.content, /<title>豆包工作国际化巡检日报-\d{4}-\d\d-\d\d \d\d:\d\d:\d\d<\/title>/u);
  assert.match(body.content, /漏翻[\s\S]*<img path="[^"]+" caption="英文，任务已启用"/u);
  assert.equal(api.filter(({ url }: { url: string }) => url.endsWith("/medias/upload_all")).length, 1);
});
