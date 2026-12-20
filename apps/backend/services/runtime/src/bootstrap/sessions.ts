import { createSessions } from "../application/session-runtime.js";
import { saveContent, mintDelivery } from "../infrastructure/host/workspace/workspace-files.js";
import {
  getReportImageForPreview,
  getSessionFileForPreview,
  getSessionAttachment,
} from "../infrastructure/persistence/session-files.js";
import { forkSession } from "../infrastructure/persistence/session-fork.js";
import * as persistence from "../infrastructure/persistence/sessions.js";
export const sessions = createSessions(
  { ...persistence, forkSession },
  { getReportImageForPreview, getSessionFileForPreview, getSessionAttachment, saveContent, mintDelivery },
);
