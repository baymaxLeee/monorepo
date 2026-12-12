import { z } from "zod";

import {
  continueSchema,
  processSchema,
  scopeSchema,
  sessionSchema,
  startSchema,
  workspaceEditSchema,
  workspaceSnapshotSchema,
} from "../../sandbox/contracts.js";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: object) => ({ description: "success", content: { "application/json": { schema } } });
const body = (name: string) => ({ required: true, content: { "application/json": { schema: ref(name) } } });
const id = { name: "id", in: "path", required: true, schema: { type: "string" } };
const scope = {
  name: "X-Sandbox-Scope",
  in: "header",
  required: true,
  schema: { type: "string" },
  description: "JSON-encoded SandboxScope",
};
const missingGuest = {
  description: "The scoped sandbox no longer exists",
  content: { "application/json": { schema: ref("SandboxNotFound") } },
};
const supersededScope = {
  description: "The reusable workspace is attached to a newer attempt",
  content: { "application/json": { schema: ref("SandboxScopeSuperseded") } },
};
const fileParams = [id, scope, { name: "path", in: "query", required: true, schema: { type: "string" } }];
const schemas = {
  SandboxNotFound: z.strictObject({ code: z.literal("sandbox_not_found"), message: z.string() }),
  SandboxScopeSuperseded: z.strictObject({ code: z.literal("sandbox_scope_superseded"), message: z.string() }),
  SandboxScope: scopeSchema,
  SandboxStart: startSchema,
  SandboxContinue: continueSchema,
  SandboxProcess: processSchema,
  SandboxSession: sessionSchema,
  SandboxWorkspaceEdit: workspaceEditSchema,
  SandboxWorkspaceSnapshot: workspaceSnapshotSchema,
};
process.stdout.write(
  JSON.stringify(
    {
      openapi: "3.1.0",
      info: { title: "Runtime Sandbox", version: "1.0.0" },
      paths: {
        "/sessions": {
          post: { requestBody: body("SandboxScope"), responses: { "201": json(ref("SandboxSession")) } },
          delete: {
            parameters: [scope],
            responses: {
              "200": json({ type: "object", properties: { destroyed: { type: "boolean" } }, required: ["destroyed"] }),
            },
          },
        },
        "/sessions/{id}/commands": {
          post: {
            parameters: [id],
            requestBody: body("SandboxStart"),
            responses: { "404": missingGuest, "200": json(ref("SandboxProcess")) },
          },
        },
        "/sessions/{id}/processes/{processId}": {
          post: {
            parameters: [id, { ...id, name: "processId" }],
            requestBody: body("SandboxContinue"),
            responses: { "404": missingGuest, "200": json(ref("SandboxProcess")) },
          },
          delete: {
            parameters: [id, { ...id, name: "processId" }, scope],
            responses: { "404": missingGuest, "200": json(ref("SandboxProcess")) },
          },
        },
        "/sessions/{id}": {
          delete: {
            parameters: [id, scope],
            responses: {
              "404": missingGuest,
              "200": json({ type: "object", properties: { destroyed: { type: "boolean" } }, required: ["destroyed"] }),
            },
          },
        },
        "/sessions/{id}/files": {
          put: {
            parameters: [
              ...fileParams,
              { name: "X-Sandbox-Workspace-Edit", in: "header", required: false, schema: { type: "string" } },
              { name: "mode", in: "query", required: false, schema: { type: "string", enum: ["create", "overwrite"] } },
              {
                name: "expected_sha256",
                in: "query",
                required: false,
                schema: { type: "string", pattern: "^[a-f0-9]{64}$" },
              },
            ],
            requestBody: {
              required: true,
              content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } },
            },
            responses: {
              "404": missingGuest,
              "200": json({ type: "object", properties: { saved: { type: "boolean" } }, required: ["saved"] }),
            },
          },
          get: {
            parameters: [
              ...fileParams,
              { name: "X-Sandbox-Workspace-Edit", in: "header", required: false, schema: { type: "string" } },
            ],
            responses: {
              "404": missingGuest,
              "200": {
                description: "original file bytes",
                content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } },
              },
            },
          },
          delete: {
            parameters: [
              ...fileParams,
              {
                name: "expected_sha256",
                in: "query",
                required: true,
                schema: { type: "string", pattern: "^[a-f0-9]{64}$" },
              },
            ],
            responses: {
              "404": missingGuest,
              "200": json({ type: "object", properties: { deleted: { type: "boolean" } }, required: ["deleted"] }),
            },
          },
        },
        "/sessions/{id}/processes": {
          delete: {
            parameters: [id, scope],
            responses: {
              "404": missingGuest,
              "409": supersededScope,
              "200": json({
                type: "object",
                properties: { terminated: { type: "boolean" } },
                required: ["terminated"],
              }),
            },
          },
        },
        "/sessions/{id}/snapshot": {
          post: {
            parameters: [id, scope],
            responses: {
              "404": missingGuest,
              "409": supersededScope,
              "200": json(ref("SandboxWorkspaceSnapshot")),
            },
          },
        },
        "/sessions/{id}/inventory": {
          get: {
            parameters: [id, scope],
            responses: {
              "404": missingGuest,
              "409": supersededScope,
              "200": json(ref("SandboxWorkspaceSnapshot")),
            },
          },
        },
        "/sessions/{id}/retain": {
          post: {
            parameters: [id, scope],
            responses: {
              "404": missingGuest,
              "409": supersededScope,
              "200": json({ type: "object", properties: { retained: { type: "boolean" } }, required: ["retained"] }),
            },
          },
        },
        "/sessions/{id}/workspace-edits": {
          post: {
            parameters: [
              id,
              scope,
              { name: "X-Sandbox-Workspace-Edit", in: "header", required: false, schema: { type: "string" } },
            ],
            responses: { "404": missingGuest, "201": json(ref("SandboxWorkspaceEdit")) },
          },
          delete: {
            parameters: [id, scope],
            requestBody: body("SandboxWorkspaceEdit"),
            responses: {
              "404": missingGuest,
              "200": json({ type: "object", properties: { released: { type: "boolean" } }, required: ["released"] }),
            },
          },
        },
      },
      components: {
        schemas: Object.fromEntries(
          Object.entries(schemas).map(([name, schema]) => [name, z.toJSONSchema(schema, { io: "input" })]),
        ),
        securitySchemes: { internalToken: { type: "apiKey", in: "header", name: "X-Internal-Token" } },
      },
      security: [{ internalToken: [] }],
    },
    null,
    2,
  ) + "\n",
);
