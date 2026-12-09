import type { z } from "zod";

import type { ToolPresentation } from "./tool-presentation.js";

export type ToolResult = {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content: Array<{ type: "text"; text: string }>;
};

export type ToolDefinition<Shape extends z.ZodRawShape> = {
  title?: string;
  annotations?: ToolPresentation["annotations"];
  description?: string;
  deprecatedReplacement?: string;
  inputSchema: Shape;
  strictInput?: boolean;
  outputSchema?: z.ZodType;
};

export type ToolRegistrar = {
  registerTool<Shape extends z.ZodRawShape>(
    name: string,
    definition: ToolDefinition<Shape>,
    handler: (input: z.infer<z.ZodObject<Shape>>) => Promise<ToolResult>,
  ): void;
};
