import { assertBusinessAccess, TenantAccessError } from "@/lib/auth/tenant-access";
import { hasBusinessPermission } from "@/lib/businesses/permissions";
import type { BusinessPermission, BusinessRole } from "@/lib/businesses/types";
import { sanitizeSecretText } from "../errors";
import type { EffectiveOrchestratorRole } from "../orchestrator/types";
import type { PromptChannel } from "../prompts/types";
import { READ_ONLY_TOOL_DEFINITIONS } from "./definitions";
import { READ_ONLY_TOOL_HANDLERS, ToolExecutionError } from "./handlers";
import { sanitizeToolOutputObject, serializeFencedToolResult } from "./sanitizer";
import {
  DEFAULT_TOOL_TIMEOUT_MS,
  type ProviderNeutralToolSchema,
  type ReadOnlyToolDefinition,
  type ReadOnlyToolHandler,
  type ReadOnlyToolName,
  type ToolExecutionContext,
  type ToolInvocationResult,
} from "./types";

const BUSINESS_ROLES = new Set<string>(["owner", "manager", "cashier", "staff"]);

function roleHasPermission(
  role: EffectiveOrchestratorRole,
  permission?: BusinessPermission,
): boolean {
  if (!permission) {
    return true;
  }
  if (role === "reseller") {
    return permission === "business:view" || permission === "business:view_reports";
  }
  if (role === "customer") {
    return permission === "business:view";
  }
  if (BUSINESS_ROLES.has(role)) {
    return hasBusinessPermission(role as BusinessRole, permission);
  }
  return false;
}

export interface RegisteredReadOnlyTool {
  readonly definition: ReadOnlyToolDefinition;
  readonly handler: ReadOnlyToolHandler;
}

/**
 * Provider-neutral Read-Only Tool Registry & Execution Layer (`VO-053`).
 * - Rejects unknown tools and any non-`read_only` registration.
 * - Enforces role, channel, server-side tenant membership, input & output Zod schemas,
 *   timeout bounds, PII/secret redaction, and `<document>` prompt-injection fencing.
 */
export class ReadOnlyToolRegistry {
  private readonly tools = new Map<string, RegisteredReadOnlyTool>();

  constructor(initialTools?: Record<ReadOnlyToolName, RegisteredReadOnlyTool>) {
    const entries =
      initialTools ??
      (Object.keys(READ_ONLY_TOOL_DEFINITIONS) as ReadOnlyToolName[]).reduce(
        (acc, name) => {
          acc[name] = {
            definition: READ_ONLY_TOOL_DEFINITIONS[name],
            handler: READ_ONLY_TOOL_HANDLERS[name],
          };
          return acc;
        },
        {} as Record<ReadOnlyToolName, RegisteredReadOnlyTool>,
      );

    for (const [name, entry] of Object.entries(entries)) {
      this.register(name, entry.definition, entry.handler);
    }
  }

  /**
   * Registers a read-only tool. Explicitly rejects any non-`"read_only"` tool
   * so mutation tools can never enter this registry.
   */
  register(name: string, definition: ReadOnlyToolDefinition, handler: ReadOnlyToolHandler): void {
    if (definition.classification !== "read_only") {
      throw new ToolExecutionError(
        "MUTATION_NOT_ALLOWED",
        403,
        `Tool '${name}' rejected: ReadOnlyToolRegistry permits classification='read_only' only`,
      );
    }
    if (definition.name !== name) {
      throw new ToolExecutionError(
        "INVALID_TOOL_DEFINITION",
        400,
        `Tool definition name '${definition.name}' does not match registry key '${name}'`,
      );
    }
    this.tools.set(name, { definition, handler });
  }

  hasTool(name: string): boolean {
    return this.tools.has(name);
  }

  getDefinition(name: string): ReadOnlyToolDefinition | undefined {
    return this.tools.get(name)?.definition;
  }

  /**
   * Lists provider-neutral JSON tool schemas permitted for the caller's effective role and channel.
   */
  listAllowedTools(
    role: EffectiveOrchestratorRole,
    channel: PromptChannel,
  ): ProviderNeutralToolSchema[] {
    const allowed: ProviderNeutralToolSchema[] = [];
    for (const { definition } of this.tools.values()) {
      if (definition.classification !== "read_only") {
        continue;
      }
      if (!definition.allowedRoles.includes(role)) {
        continue;
      }
      if (!definition.allowedChannels.includes(channel)) {
        continue;
      }
      if (!roleHasPermission(role, definition.requiredPermission)) {
        continue;
      }
      allowed.push({
        name: definition.name,
        description: definition.description,
        inputSchemaJson: definition.inputSchemaJson,
      });
    }
    return allowed;
  }

  /**
   * Executes an approved read-only tool call with full validation, authorization,
   * timeout bounding, output sanitization, and untrusted-data fencing.
   */
  async execute(
    toolName: string,
    rawArgs: unknown,
    ctx: ToolExecutionContext,
  ): Promise<ToolInvocationResult> {
    const startedAt = Date.now();
    const requestId = ctx.requestId;
    const traceId = ctx.traceId;

    const entry = this.tools.get(toolName);
    if (!entry) {
      return {
        ok: false,
        toolName,
        code: "UNKNOWN_TOOL",
        message: `Tool '${sanitizeSecretText(toolName).slice(0, 64)}' is not an approved read-only tool`,
        statusCode: 400,
        latencyMs: Date.now() - startedAt,
        requestId,
        traceId,
      };
    }

    const { definition, handler } = entry;

    if (definition.classification !== "read_only") {
      return {
        ok: false,
        toolName,
        code: "MUTATION_NOT_ALLOWED",
        message: "Only read-only tool calls are permitted",
        statusCode: 403,
        latencyMs: Date.now() - startedAt,
        requestId,
        traceId,
      };
    }

    if (!definition.allowedRoles.includes(ctx.effectiveRole)) {
      return {
        ok: false,
        toolName,
        code: "PERMISSION_DENIED",
        message: `Role '${ctx.effectiveRole}' is not permitted to invoke '${toolName}'`,
        statusCode: 403,
        latencyMs: Date.now() - startedAt,
        requestId,
        traceId,
      };
    }

    if (!definition.allowedChannels.includes(ctx.channel)) {
      return {
        ok: false,
        toolName,
        code: "CHANNEL_NOT_ALLOWED",
        message: `Tool '${toolName}' is not enabled on channel '${ctx.channel}'`,
        statusCode: 403,
        latencyMs: Date.now() - startedAt,
        requestId,
        traceId,
      };
    }

    if (!roleHasPermission(ctx.effectiveRole, definition.requiredPermission)) {
      return {
        ok: false,
        toolName,
        code: "PERMISSION_DENIED",
        message: `Insufficient business permission for tool '${toolName}'`,
        statusCode: 403,
        latencyMs: Date.now() - startedAt,
        requestId,
        traceId,
      };
    }

    const parsedInput = definition.inputSchema.safeParse(rawArgs ?? {});
    if (!parsedInput.success) {
      const issue = parsedInput.error.issues[0];
      return {
        ok: false,
        toolName,
        code: "INVALID_TOOL_ARGUMENTS",
        message: `Invalid arguments for '${toolName}': ${issue?.path.join(".") || "input"} ${
          issue?.message ?? "validation failed"
        }`,
        statusCode: 400,
        latencyMs: Date.now() - startedAt,
        requestId,
        traceId,
      };
    }

    try {
      const validatedInputRecord =
        parsedInput.data !== null && typeof parsedInput.data === "object"
          ? (parsedInput.data as Record<string, unknown>)
          : {};
      const requestedLocationId =
        typeof validatedInputRecord.locationId === "string"
          ? validatedInputRecord.locationId
          : undefined;

      if (ctx.effectiveRole !== "customer" && !ctx.skipSupabaseSessionAssertion) {
        const access = await assertBusinessAccess(ctx.supabase, ctx.businessId, {
          requiredPermission: definition.requiredPermission,
          requiredLocationId: ctx.locationId ?? requestedLocationId,
        });

        if (ctx.userId && access.callerUserId !== ctx.userId) {
          return {
            ok: false,
            toolName,
            code: "TENANT_MISMATCH",
            message: "Authenticated user does not match execution context",
            statusCode: 403,
            latencyMs: Date.now() - startedAt,
            requestId,
            traceId,
          };
        }

        if (
          ctx.workspaceId &&
          access.business.workspace_id &&
          access.business.workspace_id !== ctx.workspaceId
        ) {
          return {
            ok: false,
            toolName,
            code: "TENANT_MISMATCH",
            message: "Workspace boundary mismatch for requested business",
            statusCode: 403,
            latencyMs: Date.now() - startedAt,
            requestId,
            traceId,
          };
        }
      }

      const timeoutMs = definition.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
      const rawOutput = await executeWithTimeout(
        handler(ctx, parsedInput.data),
        timeoutMs,
        toolName,
      );

      const sanitizedOutput = sanitizeToolOutputObject(rawOutput);
      const parsedOutput = definition.outputSchema.safeParse(sanitizedOutput);
      if (!parsedOutput.success) {
        return {
          ok: false,
          toolName,
          code: "INVALID_TOOL_OUTPUT",
          message: `Tool '${toolName}' produced output that failed schema validation`,
          statusCode: 500,
          latencyMs: Date.now() - startedAt,
          requestId,
          traceId,
        };
      }

      const fencedDataBlock = serializeFencedToolResult(toolName, parsedOutput.data);

      return {
        ok: true,
        toolName: definition.name,
        classification: "read_only",
        data: parsedOutput.data,
        fencedDataBlock,
        latencyMs: Date.now() - startedAt,
        requestId,
        traceId,
      };
    } catch (error) {
      return normalizeToolError(error, toolName, startedAt, requestId, traceId);
    }
  }
}

async function executeWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  toolName: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new ToolExecutionError(
              "TOOL_TIMEOUT",
              504,
              `Read-only tool '${toolName}' timed out after ${timeoutMs}ms`,
            ),
          );
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function normalizeToolError(
  error: unknown,
  toolName: string,
  startedAt: number,
  requestId: string,
  traceId: string,
): ToolInvocationResult {
  if (error instanceof TenantAccessError) {
    return {
      ok: false,
      toolName,
      code: error.code,
      message: sanitizeSecretText(error.message),
      statusCode: error.status,
      latencyMs: Date.now() - startedAt,
      requestId,
      traceId,
    };
  }

  if (error instanceof ToolExecutionError) {
    return {
      ok: false,
      toolName,
      code: error.code,
      message: sanitizeSecretText(error.message),
      statusCode: error.statusCode,
      latencyMs: Date.now() - startedAt,
      requestId,
      traceId,
    };
  }

  return {
    ok: false,
    toolName,
    code: "TOOL_EXECUTION_FAILED",
    message: `Unable to execute read-only tool '${toolName}'`,
    statusCode: 500,
    latencyMs: Date.now() - startedAt,
    requestId,
    traceId,
  };
}

let defaultRegistry: ReadOnlyToolRegistry | null = null;

export function getReadOnlyToolRegistry(): ReadOnlyToolRegistry {
  if (!defaultRegistry) {
    defaultRegistry = new ReadOnlyToolRegistry();
  }
  return defaultRegistry;
}
