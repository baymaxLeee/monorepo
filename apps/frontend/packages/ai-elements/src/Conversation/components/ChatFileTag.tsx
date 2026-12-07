import { FileTag } from "../../FileTag";

export function ChatFileTag({
  filename,
  title,
  path = filename,
  onOpen,
}: {
  filename: string;
  title: string;
  path?: string;
  onOpen?: () => void;
}) {
  return <FileTag filename={filename} title={title} path={path} onOpen={onOpen} variant="inline" />;
}
