import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ZodError } from "zod";
import { LoyverseClient } from "./loyverse/client.js";
import { LoyverseApiError } from "./loyverse/errors.js";
import { assertAnnotated, tools } from "./registry.js";
import type { ToolContext } from "./tools/types.js";
import type { ServerConfig } from "./config.js";

export const SERVER_NAME = "loyverse";
export const SERVER_VERSION = "0.1.1";

/**
 * Build the MCP server around one Loyverse client. The client is a parameter
 * rather than a module global so a remote deployment can build a server per
 * authenticated session without any shared token state.
 */
export interface ServerOptions {
  /**
   * Withhold the write tools entirely. The remote server passes false for a
   * read-only grant, so a narrowed token cannot even see a tool it could not
   * use. Hiding beats refusing: the model never proposes the action.
   */
  allowWrites?: boolean;
}

export function createServer(config: ServerConfig, options: ServerOptions = {}): McpServer {
  assertAnnotated();

  const allowWrites = options.allowWrites !== false;
  const exposed = allowWrites ? tools : tools.filter((t) => t.annotations.readOnlyHint);

  const ctx: ToolContext = {
    client: new LoyverseClient({
      accessToken: config.accessToken,
      baseUrl: config.baseUrl,
      timeoutMs: config.timeoutMs,
    }),
  };

  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions:
        "Tools for a Loyverse point-of-sale account: catalogue, stock, customers, receipts and sales reporting. " +
        "Call loyverse_get_merchant once to learn the account's currency and decimal places before formatting money. " +
        "Prefer loyverse_sales_summary over paging through raw receipts. " +
        "Sales history is limited to the last 31 days unless the account has the Unlimited Sales History add-on. " +
        (allowWrites
          ? "Creating receipts, issuing refunds, setting stock and deleting records all change the merchant's live books: " +
            "state exactly what will change and get the user's agreement before calling those."
          : "This connection is read-only: it was granted read scope only, so no tool here can change the account. " +
            "If the user asks for a change, say it needs a connection with write access rather than implying it was refused."),
    },
  );

  for (const tool of exposed) {
    server.registerTool(
      tool.name,
      {
        title: tool.annotations.title,
        description: tool.description,
        inputSchema: tool.rawSchema,
        annotations: tool.annotations,
      },
      async (args: Record<string, unknown>) => {
        try {
          const result = await tool.handler(args ?? {}, ctx);
          return {
            content: [{ type: "text" as const, text: JSON.stringify(result ?? {}, null, 2) }],
          };
        } catch (error) {
          return { content: [{ type: "text" as const, text: describe(error) }], isError: true };
        }
      },
    );
  }

  return server;
}

function describe(error: unknown): string {
  if (error instanceof ZodError) {
    const issues = error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    return `These arguments are not valid:\n${issues.join("\n")}`;
  }
  if (error instanceof LoyverseApiError) {
    return [
      `Loyverse API error ${error.status} (${error.code}): ${error.message}`,
      error.guidance,
    ].join("\n");
  }
  if (error instanceof Error) {
    return error.name === "AbortError"
      ? "The request to Loyverse timed out. Try a narrower filter or a smaller limit."
      : `${error.name}: ${error.message}`;
  }
  return `Unexpected error: ${String(error)}`;
}
