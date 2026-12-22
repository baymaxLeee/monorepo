import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { z } from "zod";

import { request, stageReport, type ReadFile } from "./report.js";

export type ReportHost = {
  binary: string;
  read: ReadFile;
  identity: { as: "user"; home: string; supervisor: string } | { as: "bot"; appId: string; appSecret: string };
};

type Run = (args: string[]) => Promise<unknown>;

const deniedImage = z.object({
  kind: z.literal("image"),
  status: z.literal("upload_failed"),
  error: z.object({ code: z.literal(99991672) }),
});

// The CLI's environment provider expects a tenant token for --as bot.
// Exchange once per report and keep the app secret out of every child process.
async function tenantToken(identity: Extract<ReportHost["identity"], { as: "bot" }>, signal: AbortSignal) {
  signal.throwIfAborted();
  try {
    const response = await fetch("https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ app_id: identity.appId, app_secret: identity.appSecret }),
      redirect: "error",
      signal,
    });
    if (response.ok) {
      const result = z
        .object({ code: z.literal(0), tenant_access_token: z.string().min(1) })
        .parse(await response.json());
      return result.tenant_access_token;
    }
  } catch {
    signal.throwIfAborted();
  }
  throw new Error("Feishu bot authentication failed. Check the Runtime app credentials and connectivity.");
}

async function command(host: ReportHost, directory: string, signal: AbortSignal): Promise<Run> {
  const identity = host.identity;
  const env = {
    PATH: "/usr/bin:/bin",
    TMPDIR: directory,
    LARKSUITE_CLI_NO_UPDATE_NOTIFIER: "1",
    LARKSUITE_CLI_NO_SKILLS_NOTIFIER: "1",
    ...(identity.as === "user"
      ? { HOME: identity.home }
      : {
          HOME: directory,
          LARKSUITE_CLI_CONFIG_DIR: join(directory, ".lark-cli"),
          LARKSUITE_CLI_BRAND: "feishu",
          LARKSUITE_CLI_APP_ID: identity.appId,
          LARKSUITE_CLI_TENANT_ACCESS_TOKEN: await tenantToken(identity, signal),
        }),
  };
  return async (args) => {
    signal.throwIfAborted();
    const local = identity.as === "user";
    const argv = [...args, "--as", identity.as];
    const operation = args.slice(0, 2).join(" ");
    // Do not propagate stderr, CLI diagnostics, the process environment or document content to the model.
    const failure = new Error("Feishu " + operation + " failed. Check access and the daily report before retrying.");
    return new Promise((resolve, reject) => {
      const child = execFile(
        local ? identity.supervisor : host.binary,
        local ? ["lark-cli", "--native", host.binary, ...argv] : argv,
        { cwd: directory, env, encoding: "utf8" },
        (error, stdout) => {
          signal.removeEventListener("abort", stop);
          if (signal.aborted) return reject(signal.reason);
          try {
            const result = JSON.parse(stdout);
            // A non-zero exit can mean the text was committed but media upload failed.
            const failures = result.data?.local_resource_failures;
            if (Array.isArray(failures) && failures.length) {
              if (!local && failures.some((item) => deniedImage.safeParse(item).success))
                return reject(
                  new Error(
                    "Feishu may have saved the report text. Screenshot upload requires docs:document.media:upload. Check the document and do not resend the report.",
                  ),
                );
              return reject(
                new Error(
                  "Feishu may have saved the text without all screenshots. Check the document before taking further action.",
                ),
              );
            }
            if (error || result.ok !== true) throw failure;
            resolve(result.data);
          } catch {
            reject(failure);
          }
        },
      );
      function stop() {
        if (local) child.stdin?.end();
        else child.kill();
      }
      signal.addEventListener("abort", stop, { once: true });
    });
  };
}

export const reportParentToken = "IZoQwZYnbi3rFAknvEMcW09JnCb";
const token = z.string().regex(/^[a-zA-Z0-9]+$/u);
const childNode = z.object({
  title: z.string(),
  obj_type: z.string(),
  obj_token: token,
  parent_node_token: token,
  node_type: z.string(),
});

// A timestamp is a display name. Two sessions may publish in the same second.
export async function syncReport(run: Run, report: Awaited<ReturnType<typeof stageReport>>) {
  const root = z
    .object({ node_token: z.literal(reportParentToken), obj_token: token })
    .parse(await run(["wiki", "+node-get", "--node-token", reportParentToken]));
  const result = await run([
    "docs",
    "+create",
    "--parent-token",
    reportParentToken,
    "--title",
    report.title,
    "--doc-format",
    "xml",
    "--content",
    "@./report.xml",
  ]);
  const created = z
    .object({
      document: z.object({
        document_id: token,
        url: z.url({ protocol: /^https$/u, hostname: /(^|\.)(feishu\.cn|larkoffice\.com|larksuite\.com)$/iu }),
      }),
    })
    .parse(result).document;
  const { document_id: id, url } = created;
  const node = childNode.parse(await run(["wiki", "+node-get", "--node-token", id]));
  if (
    id === root.obj_token ||
    node.parent_node_token !== reportParentToken ||
    node.obj_type !== "docx" ||
    node.obj_token !== id ||
    node.node_type !== "origin" ||
    node.title !== report.title
  )
    throw new Error("Cannot verify the new report under the authorized wiki parent. Do not resend.");
  const {
    document: { content },
  } = z
    .object({ document: z.object({ content: z.string() }) })
    .parse(await run(["docs", "+fetch", "--doc", id, "--detail", "full"]));
  const records = content.match(/>巡检记录 [0-9a-f]{16}<\/h2>/gu);
  if (records?.length !== 1 || records[0] !== ">" + report.marker + "</h2>")
    throw new Error("Cannot verify the new report content. Check the document and do not resend.");
  const images = Array.from(content.matchAll(/<img\s[^>]*>/gu), ([tag]) =>
    /\bsrc="[a-zA-Z0-9]+"/u.test(tag) ? /\bname="([^"]+)"/u.exec(tag)?.[1] : undefined,
  );
  if (images.length !== report.images.length || images.some((name, i) => name !== report.images[i]))
    throw new Error("Publication could not be verified. Check the original document and screenshots.");
  return { url, screenshots: images.length, verified: true };
}

export async function publishReport(input: unknown, host: ReportHost | undefined, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!host) throw new Error("Feishu reporting is not configured on this host. Keep the workspace reports.");
  const params = request.parse(input);
  const directory = await mkdtemp(join(tmpdir(), "i18n-report-"));
  try {
    const report = await stageReport(params, host.read, directory, signal);
    return await syncReport(await command(host, directory, signal), report);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
