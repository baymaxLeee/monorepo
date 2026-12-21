import type { ChatUIMessage } from "./chat-message";
import { indexMessageFiles, type MessageFile, type MessageFiles } from "./message-files";

type ReportImage = Pick<MessageFile, "file_id" | "workspace_path" | "etag" | "media_type">;
export type ReportImages = { path: string; images: ReportImage[]; blockedPaths?: string[] };
export type ReportImageLoader = (src: string) => Promise<string>;

const raster = /^image\/(?:png|jpeg|webp|gif)$/iu;
const reportExtension = /\.(?:md|markdown|html?)$/iu;

export function reportImages(path: string, files?: MessageFiles, mediaType = ""): ReportImages | undefined {
  if (!files || (!reportExtension.test(path) && !/^text\/(?:markdown|html)$/iu.test(mediaType))) return;
  const images: ReportImage[] = [];
  const blockedPaths: string[] = [];
  for (const [filePath, file] of files.paths) {
    if (!file) {
      blockedPaths.push(filePath);
      continue;
    }
    if (!raster.test(file.media_type)) continue;
    const { file_id, workspace_path, etag, media_type } = file;
    images.push({ file_id, workspace_path, etag, media_type });
  }
  if (blockedPaths.length) return { path, images, blockedPaths };
  return images.length ? { path, images } : undefined;
}

// Resolve prior publications only when opening a local report, within the active branch.
export function workspaceReportImages(path: string, messages: readonly ChatUIMessage[], current?: ReportImages) {
  if (!reportExtension.test(path)) return current;
  const files = indexMessageFiles(
    messages.flatMap((message) =>
      message.role === "assistant" ? message.parts.filter((part) => part.type === "data-file") : [],
    ),
  );
  const published = reportImages(path, files);
  if (!current || !published) return current ?? published;

  // The clicked message may be on a separately loaded history page.
  const blocked = new Set([...(published.blockedPaths ?? []), ...(current.blockedPaths ?? [])]);
  const images = new Map(published.images.map((image) => [image.workspace_path, image]));
  for (const image of current.images) {
    const previous = images.get(image.workspace_path);
    if (previous && (previous.file_id !== image.file_id || previous.etag !== image.etag))
      blocked.add(image.workspace_path);
    images.set(image.workspace_path, image);
  }
  for (const key of blocked) images.delete(key);
  return { path, images: [...images.values()], ...(blocked.size && { blockedPaths: [...blocked] }) };
}

// Resolve against the document directory, never against the host origin or a signed URL.
function imagePath(path: string, src: string) {
  if (/[?#]|%2f|%5c/iu.test(src)) return;
  let target;
  try {
    target = decodeURIComponent(src);
  } catch {
    return;
  }
  if (!target || /[\\\p{Cc}]|^[a-z][a-z\d+.-]*:|^\/\//iu.test(target)) return;
  const absolute = target.startsWith("/");
  if (absolute && !path.startsWith("/")) return;
  const segments = absolute ? [""] : path.replace(/^\.\//u, "").split("/").slice(0, -1);
  const directoryDepth = segments.length;
  let insideDirectory = !absolute;
  for (const segment of target.slice(absolute ? 1 : 0).split("/")) {
    if (!segment) return;
    if (segment === ".") continue;
    if (segment === "..") {
      if (!segments.at(-1)) return;
      if (segments.length <= directoryDepth) insideDirectory = false;
      segments.pop();
    } else {
      if (segment.startsWith(".")) insideDirectory = false;
      segments.push(segment);
    }
  }
  const relative =
    insideDirectory && /\.(?:png|jpe?g|webp|gif)$/iu.test(target)
      ? segments.slice(directoryDepth).join("/")
      : undefined;
  return { path: segments.join("/"), relative };
}

function imageData(blob: Blob) {
  if (!raster.test(blob.type)) throw new Error("Unsupported report image");
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

function createImageLoader(
  documentPath: string,
  report: ReportImages | undefined,
  read: (path: string, source: ReportImage | string) => Promise<Blob>,
): ReportImageLoader {
  const cache = new Map<string, Promise<string>>();
  return async (src) => {
    if (/^data:image\/(?:png|jpeg|webp|gif);base64,[a-z\d+/]+=*$/iu.test(src)) return src;
    const target = imagePath(documentPath, src);
    if (!target || report?.blockedPaths?.includes(target.path)) return "";
    const source = report?.images.find((item) => item.workspace_path === target.path) ?? target.relative;
    if (!source) return "";
    let image = cache.get(target.path);
    if (!image) {
      image = read(target.path, source)
        .then(imageData)
        .catch(() => "");
      cache.set(target.path, image);
    }
    return image;
  };
}

export function reportImageLoader(
  report: ReportImages,
  readPublished: (file: ReportImage) => Promise<Blob>,
  readRelative: (relative: string) => Promise<Blob>,
) {
  return createImageLoader(report.path, report, (_, source) =>
    typeof source === "string" ? readRelative(source) : readPublished(source),
  );
}

export function workspaceReportImageLoader(
  documentPath: string,
  report: ReportImages | undefined,
  read: (path: string) => Promise<Blob>,
) {
  return createImageLoader(documentPath, report, (path) => read(path));
}

// A detached document has no browsing context. Only the static, isolated preview
// receives image data. The original document stays editable with relative paths.
export async function reportHtml(content: string, load: ReportImageLoader) {
  const doc = document.implementation.createHTMLDocument("");
  doc.documentElement.innerHTML = content;
  const images = Array.from(doc.querySelectorAll("img[src]"));
  if (!images.length) return;
  doc.querySelectorAll("base, meta[http-equiv], source[srcset]").forEach((node) => node.remove());
  const policy = doc.createElement("meta");
  policy.httpEquiv = "Content-Security-Policy";
  policy.content = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";
  doc.head.prepend(policy);
  await Promise.all(
    images.map(async (image) => {
      const url = await load(image.getAttribute("src")!);
      image.removeAttribute("srcset");
      if (url) image.setAttribute("src", url);
      else image.removeAttribute("src");
    }),
  );
  return "<!doctype html>" + doc.documentElement.outerHTML;
}
