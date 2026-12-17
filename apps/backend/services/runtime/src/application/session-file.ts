export interface SessionFile {
  id: string;
  session_id: string;
  title: string;
  filename: string;
  workspace_path: string;
  workspace_state: "live" | "deleted";
  path_generation: number;
  mime_type: string;
  size: number;
  asset_id: string;
  revision_id: string;
  sha256: string;
  editable: boolean;
  edit_max_bytes: number;
  etag: string;
  last_writer: { type: "unknown" | "user" | "agent"; id: string | null };
  created_at: string;
  updated_at: string;
}
