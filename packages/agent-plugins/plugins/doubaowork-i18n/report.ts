import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

export const request = z.strictObject({
  date: z.iso.date(),
  environment: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/u),
});

const publicationTime = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Shanghai",
  dateStyle: "short",
  timeStyle: "medium",
  hourCycle: "h23",
});

export function reportTitle() {
  return "豆包工作国际化巡检日报-" + publicationTime.format(new Date());
}

export type ReadFile = (relative: string, signal: AbortSignal) => Promise<Uint8Array | null>;

function escapeXml(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

// Interpret only the inspection guide's block syntax. No raw tags, arbitrary paths or remote images reach the CLI.
export async function stageReport(
  input: z.infer<typeof request>,
  read: ReadFile,
  directory: string,
  signal: AbortSignal,
) {
  const { date, environment } = input;
  const file = "reports/i18n-" + date + "-" + environment + ".md";
  const bytes = await read(file, signal);
  const markdown = bytes && new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim();
  if (!markdown) throw new Error("Missing or empty inspection report: " + file);
  const context = "巡检日期 " + date + "　环境 " + environment;
  const digest = createHash("sha256").update(context).update("\n").update(markdown);
  const blocks = ["<p>" + context + "</p>"];
  const images: string[] = [];
  for (const line of markdown.split(/\r?\n/u)) {
    signal.throwIfAborted();
    const text = line.trim();
    if (!text) continue;
    const image = /^!\[([^\]]+)\]\(\.\.\/screenshots\/(screenshot-[0-9a-f-]{36}\.png)\)$/u.exec(text);
    if (image) {
      const name = image[2]!;
      if (!images.includes(name)) {
        const png = await read("screenshots/" + name, signal);
        if (!png || !Buffer.from(png.subarray(0, 8)).equals(Buffer.from("89504e470d0a1a0a", "hex")))
          throw new Error("Missing or invalid PNG evidence: " + name);
        digest.update(png);
        await writeFile(join(directory, name), png, { flag: "wx", signal });
      }
      images.push(name);
      blocks.push('<img path="@./' + name + '" caption="' + escapeXml(image[1]!) + '"/>');
      continue;
    }
    if (text.includes("![") || /<img\b/iu.test(text))
      throw new Error("Each screenshot must use its published relative PNG path on a separate line.");
    const heading = /^(#{1,6})\s+(.+)$/u.exec(text);
    const bold = /^\*\*(.+)\*\*$/u.exec(text);
    if (heading) {
      const tag = "h" + heading[1]!.length;
      blocks.push("<" + tag + ">" + escapeXml(heading[2]!) + "</" + tag + ">");
    } else if (bold) blocks.push("<p><b>" + escapeXml(bold[1]!) + "</b></p>");
    else blocks.push("<p>" + escapeXml(text) + "</p>");
  }
  const marker = "巡检记录 " + digest.digest("hex").slice(0, 16);
  await writeFile(join(directory, "report.xml"), "<h2>" + marker + "</h2>" + blocks.join(""), {
    flag: "wx",
    signal,
  });
  return { title: reportTitle(), marker, images };
}
