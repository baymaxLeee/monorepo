// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import type { JSONSchema7 } from "@ai-sdk/provider";

// The browser catalog uses flat objects with primitive fields, enums and arrays.
function renderType(schema: JSONSchema7 | boolean): string {
  if (typeof schema === "boolean") return "unknown";
  if (schema.enum) return schema.enum.map((value) => JSON.stringify(value)).join(" | ");
  switch (schema.type) {
    case "integer":
      return "number";
    case "string":
    case "number":
    case "boolean":
      return schema.type;
    case "array":
      if (!schema.items || Array.isArray(schema.items)) return "unknown[]";
      return typeof schema.items !== "boolean" && schema.items.enum
        ? `(${renderType(schema.items)})[]`
        : `${renderType(schema.items)}[]`;
    default:
      return "unknown";
  }
}

export function renderToolSignature(
  { name, inputSchema }: { name: string; inputSchema: JSONSchema7 },
  output: string,
  optionalInput: boolean,
) {
  const fields = Object.entries(inputSchema.properties ?? {}).map(([key, value]) => {
    const optional = inputSchema.required?.includes(key) ? "" : "?";
    return `${key}${optional}: ${renderType(value)}`;
  });
  const input = fields.length ? `{ ${fields.join("; ")} }` : "{}";
  return `tools.${name}(input${optionalInput ? "?" : ""}: ${input}): Promise<${output}>`;
}
