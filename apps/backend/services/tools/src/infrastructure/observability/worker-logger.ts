import { createLogger, type Logger } from "@backend/platform-node/foundation";

export const logger: Logger = createLogger({ service: "tools-server" });
