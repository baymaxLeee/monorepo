import { realpath } from "node:fs/promises";
import { parseArgs } from "node:util";

import { deployedPlatform, localPlatform, platformUrl } from "@repo/runtime-local/platform-url";
import { z } from "zod";
export const help = [
  "Comer",
  "",
  "comer [chat] [--workspace DIR] [--provider ID] [--tui-mode fullscreen|regular]",
  "comer login | logout",
  "comer list",
  "comer resume [SESSION] [--tui-mode fullscreen|regular]",
  'comer exec [--session SESSION | --provider ID [--workspace DIR]] "消息"',
  "comer stop SESSION --turn TURN",
  "",
  "在浏览器登录平台，与桌面应用共享本机凭据。脚本请先执行 comer login。--json 输出 JSON Lines。",
  "默认使用本机开发站点。--vps 连接部署站点，--origin URL 指定平台。--allow-http 仅供远程 HTTP 测试。",
  "首次发送时默认授权读写启动目录，--workspace DIR 可改选项目。继续会话沿用原项目。",
  "模型请求会发送到平台。新会话使用审批模式。",
  "输入 / 查看命令，Tab 补全，Enter 选择。支持 /settings、/model、/scoped-models、/thinking、/permissions、/respond、/steer、/stop、/session、/copy、/hotkeys、/reload、/resume、/new、/fork、/clone、/tree 和 /quit。",
  "交互式新会话自动使用默认对话模型和中等推理强度，输入 /model 或 /thinking 可以调整。",
  "交互模式默认全屏。点击执行过程切换当前轮次，Ctrl+O 切换全部。/settings 可切换终端原生滚动。",
  "按 Ctrl+V 粘贴图片，或拖入文件、输入 @./路径。Ctrl+J 换行。运行中 Enter 追加指令，Alt+Enter 排到下一轮。",
  "非终端可用 /choose 交互ID 选项ID、/answer 交互ID 文本。",
].join("\n");

export async function parseCliArgs(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      origin: { type: "string" },
      vps: { type: "boolean" },
      "allow-http": { type: "boolean" },
      workspace: { type: "string" },
      provider: { type: "string" },
      session: { type: "string" },
      turn: { type: "string" },
      "tui-mode": { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(help);
    return;
  }
  if (process.platform !== "darwin") throw new Error("本地执行目前仅支持 macOS");
  const [command = "chat", ...args] = positionals;
  const interactive = command === "resume" || command === "chat";
  const terminal = !!process.stdin.isTTY;
  const useTui = interactive && !values.json && terminal && !!process.stdout.isTTY;

  const creating = command === "chat" || (command === "exec" && values.session === undefined);
  const pickSession = command === "resume" && useTui && args.length === 0;
  const id = command === "resume" || command === "stop" ? args[0] : values.session;
  if (
    (values["tui-mode"] !== undefined &&
      (!useTui || (values["tui-mode"] !== "fullscreen" && values["tui-mode"] !== "regular"))) ||
    (values.vps && values.origin !== undefined) ||
    !["login", "logout", "chat", "list", "resume", "exec", "stop"].includes(command) ||
    (command === "exec"
      ? !args.join(" ").trim()
      : !pickSession && args.length !== (command === "resume" || command === "stop" ? 1 : 0)) ||
    (values.session !== undefined && command !== "exec") ||
    (id !== undefined && !z.uuid().safeParse(id).success) ||
    (command === "stop" ? !values.turn : values.turn !== undefined) ||
    (creating
      ? values.workspace === "" || (!values.provider && !useTui)
      : values.workspace !== undefined || values.provider !== undefined)
  )
    throw new Error(help);
  const configured = values.origin ?? process.env.COMER_PLATFORM_URL ?? (values.vps ? deployedPlatform : localPlatform);
  const url = platformUrl(configured, values["allow-http"] || (values.vps && configured === deployedPlatform));
  const origin = url.origin;
  if (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    process.stderr.write("警告：正在使用未加密的 HTTP 测试平台 " + origin + "，请勿使用正式账号。\n");
  const workspace = creating ? await realpath(values.workspace ?? process.cwd()) : null;

  return {
    values,
    tuiMode: values["tui-mode"] === "regular" ? ("regular" as const) : ("fullscreen" as const),
    command,
    args,
    interactive,
    terminal,
    useTui,
    pickSession,
    id,
    origin,
    workspace,
  };
}
