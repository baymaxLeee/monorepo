import { createTaskService } from "../application/tasks/service.js";
import { taskStore } from "../infrastructure/persistence/tasks.js";
import { taskWorkflows } from "../infrastructure/workflow/runs.js";
import { getTaskType } from "./registry.js";

export const mediaTasks = createTaskService(taskStore, taskWorkflows, getTaskType);
