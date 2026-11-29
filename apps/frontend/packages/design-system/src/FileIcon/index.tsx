import { cn } from "@repo/shared";
import {
  BookOpenText,
  Braces,
  CodeXml,
  Container,
  Database,
  FileArchive,
  FileAudio2,
  FileCog,
  FileImage,
  FileKey2,
  FileLock2,
  FileQuestion,
  FileSpreadsheet,
  FileTerminal,
  FileText,
  FileType2,
  FileVideo2,
  GitBranch,
  Hash,
  Package,
  type LucideIcon,
  type LucideProps,
} from "lucide-react";
import { forwardRef } from "react";

export interface FileIconProps extends Omit<LucideProps, "ref"> {
  filename: string;
}

const FILE_ICON_MAP: Record<string, LucideIcon> = {
  "7z": FileArchive,
  ai: FileImage,
  avi: FileVideo2,
  bash: FileTerminal,
  bmp: FileImage,
  c: CodeXml,
  cc: CodeXml,
  conf: FileCog,
  cpp: CodeXml,
  cs: CodeXml,
  css: Hash,
  csv: FileSpreadsheet,
  db: Database,
  dockerfile: Container,
  doc: FileText,
  docx: FileText,
  env: FileCog,
  gif: FileImage,
  gitignore: GitBranch,
  go: CodeXml,
  gz: FileArchive,
  h: CodeXml,
  hpp: CodeXml,
  htm: CodeXml,
  html: CodeXml,
  ini: FileCog,
  java: CodeXml,
  jpeg: FileImage,
  jpg: FileImage,
  js: FileType2,
  json: Braces,
  jsx: FileType2,
  key: FileKey2,
  lock: FileLock2,
  log: FileText,
  m4a: FileAudio2,
  makefile: FileTerminal,
  md: BookOpenText,
  mdx: BookOpenText,
  mov: FileVideo2,
  mp3: FileAudio2,
  mp4: FileVideo2,
  npmrc: FileCog,
  odp: FileText,
  ods: FileSpreadsheet,
  odt: FileText,
  pdf: FileText,
  pem: FileKey2,
  png: FileImage,
  ppt: FileText,
  pptx: FileText,
  proto: CodeXml,
  py: CodeXml,
  rar: FileArchive,
  rb: CodeXml,
  rs: CodeXml,
  sass: Hash,
  scss: Hash,
  sh: FileTerminal,
  sql: Database,
  sqlite: Database,
  svg: FileImage,
  tar: FileArchive,
  toml: FileCog,
  ts: FileType2,
  tsx: FileType2,
  txt: FileText,
  wav: FileAudio2,
  webm: FileVideo2,
  xls: FileSpreadsheet,
  xlsx: FileSpreadsheet,
  xml: CodeXml,
  yaml: FileCog,
  yml: FileCog,
  zip: FileArchive,
};

const FILE_NAME_ICON_MAP: Record<string, LucideIcon> = {
  ".env": FileCog,
  ".gitignore": GitBranch,
  ".npmrc": FileCog,
  dockerfile: Container,
  makefile: FileTerminal,
  "package-lock.json": FileLock2,
  "package.json": Package,
  "pnpm-lock.yaml": FileLock2,
  "yarn.lock": FileLock2,
  "jsconfig.json": FileCog,
  "tsconfig.json": FileCog,
};

function getFileName(filename: string): string {
  return filename.trim().toLowerCase().replaceAll("\\", "/").split("/").at(-1) ?? "";
}

function getFileExt(filename: string): string {
  const cleanName = filename.startsWith(".") ? filename.slice(1) : filename;
  const index = cleanName.lastIndexOf(".");
  return index >= 0 ? cleanName.slice(index + 1) : cleanName;
}

export function getFileIcon(filename: string): LucideIcon {
  const fileName = getFileName(filename);
  return FILE_NAME_ICON_MAP[fileName] ?? FILE_ICON_MAP[getFileExt(fileName)] ?? FileQuestion;
}

export const FileIcon = forwardRef<SVGSVGElement, FileIconProps>(
  ({ filename, className, size = 16, strokeWidth = 2, ...props }, ref) => {
    const Icon = getFileIcon(filename);

    return (
      <Icon
        ref={ref}
        aria-hidden="true"
        size={size}
        strokeWidth={strokeWidth}
        className={cn("shrink-0", className)}
        {...props}
      />
    );
  },
);

FileIcon.displayName = "FileIcon";
