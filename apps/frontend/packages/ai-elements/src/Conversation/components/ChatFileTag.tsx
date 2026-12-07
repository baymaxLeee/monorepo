import { FileTag } from "../../FileTag";

export function ChatFileTag({
  filename,
  title,
  displayPath = filename,
  onOpen,
}: {
  filename: string;
  title: string;
  displayPath?: string;
  onOpen?: () => void;
}) {
  return <FileTag filename={filename} title={title} displayPath={displayPath} onOpen={onOpen} variant="inline" />;
}
