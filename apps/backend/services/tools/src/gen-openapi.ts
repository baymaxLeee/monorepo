import { webSearchInputSchema, webSearchOutputSchema } from "@repo/platform-client/contracts";
import { remoteMediaResultSchema } from "@repo/platform-client/tools";
import { z } from "zod";

import { generationSchema, referenceSchema, cancelSchema } from "./api/http/routes/generations.js";
function content(schema: z.ZodType) {
  const { $schema: _schema, ...json } = z.toJSONSchema(schema, { unrepresentable: "any" });
  return { content: { "application/json": { schema: json } } };
}
function operation(operationId: string, request: z.ZodType, response: z.ZodType) {
  return {
    post: {
      operationId,
      requestBody: { required: true, ...content(request) },
      responses: { 200: { description: "Success", ...content(response) } },
    },
  };
}
process.stdout.write(
  JSON.stringify(
    {
      openapi: "3.1.0",
      info: { title: "Platform tools", version: "1.0.0" },
      paths: {
        "/search": operation("searchWeb", webSearchInputSchema, webSearchOutputSchema),
        "/generations": operation("generateMedia", generationSchema, remoteMediaResultSchema),
        "/generations/references": operation(
          "prepareReference",
          referenceSchema,
          z.object({ uploadId: z.uuid(), uploadUrl: z.string(), completed: z.boolean() }),
        ),
        "/generations/cancel": operation("cancelGeneration", cancelSchema, z.object({ status: z.string() })),
      },
    },
    null,
    2,
  ) + "\n",
);
