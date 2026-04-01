import type {
  SquadPermissionHandler,
  SquadPermissionRequest,
  SquadSessionHooks,
  SquadTool,
  SquadToolResultObject,
  SquadToolScope,
} from './types.js';

export interface ToolExecutionEvent {
  type: 'tool:started' | 'tool:completed' | 'tool:timeout' | 'tool:permission_denied' | 'tool:failed';
  sessionId: string;
  toolCallId: string;
  toolName: string;
  timestamp: number;
  attempt?: number;
  timeoutMs?: number;
  error?: string;
}

export interface ToolExecutorOptions {
  defaultTimeoutMs: number;
  emitEvent?: (event: ToolExecutionEvent) => void;
}

export interface ToolExecutionContext {
  sessionId: string;
  toolCallId: string;
  cwd?: string;
  scope?: SquadToolScope;
  onPermissionRequest?: SquadPermissionHandler;
  hooks?: Pick<SquadSessionHooks, 'onPreToolUse' | 'onPostToolUse'>;
}

interface ToolExecutionTelemetry extends Record<string, unknown> {
  eventType: ToolExecutionEvent['type'];
  toolName: string;
  toolCallId: string;
  sessionId: string;
  timestamp: number;
  attempt?: number;
  timeoutMs?: number;
  reason?: string;
}

interface TimedAttemptSuccess {
  kind: 'success';
  value: unknown;
}

interface TimedAttemptTimeout {
  kind: 'timeout';
}

interface TimedAttemptFailure {
  kind: 'failure';
  error: unknown;
}

type TimedAttemptResult = TimedAttemptSuccess | TimedAttemptTimeout | TimedAttemptFailure;

export class ToolExecutor {
  private readonly defaultTimeoutMs: number;
  private readonly emitEvent?: (event: ToolExecutionEvent) => void;

  constructor(options: ToolExecutorOptions) {
    this.defaultTimeoutMs = options.defaultTimeoutMs;
    this.emitEvent = options.emitEvent;
  }

  async executeTool<TArgs>(
    tool: SquadTool<TArgs>,
    initialArgs: TArgs,
    context: ToolExecutionContext,
  ): Promise<SquadToolResultObject> {
    const cwd = context.cwd ?? process.cwd();
    const scope = context.scope ?? 'session';
    const timeoutMs = tool.timeoutMs ?? this.defaultTimeoutMs;

    const preToolOutput = await context.hooks?.onPreToolUse?.({
      timestamp: Date.now(),
      cwd,
      toolName: tool.name,
      toolArgs: initialArgs,
    }, {
      sessionId: context.sessionId,
    });

    if (preToolOutput?.permissionDecision === 'deny') {
      return this.createDeniedResult(
        tool,
        context,
        preToolOutput.permissionDecisionReason ?? 'Blocked by pre-tool hook.',
      );
    }

    const toolArgs = (preToolOutput?.modifiedArgs ?? initialArgs) as TArgs;

    const scopeViolation = this.validateScope(tool, scope);
    if (scopeViolation) {
      return this.createDeniedResult(tool, context, scopeViolation);
    }

    const permissionDenied = await this.checkPermission(tool, toolArgs, context, scope);
    if (permissionDenied) {
      return permissionDenied;
    }

    const maxAttempts = Math.max(1, (tool.retryOnTimeout ?? 0) + 1);

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      this.emit({
        type: 'tool:started',
        sessionId: context.sessionId,
        toolCallId: context.toolCallId,
        toolName: tool.name,
        timestamp: Date.now(),
        attempt,
        timeoutMs,
      });

      const attemptResult = await this.runAttempt(tool, toolArgs, context, timeoutMs);

      if (attemptResult.kind === 'timeout') {
        this.emit({
          type: 'tool:timeout',
          sessionId: context.sessionId,
          toolCallId: context.toolCallId,
          toolName: tool.name,
          timestamp: Date.now(),
          attempt,
          timeoutMs,
          error: `Tool ${tool.name} timed out after ${timeoutMs}ms.`,
        });

        if (attempt < maxAttempts) {
          continue;
        }

        return this.applyPostToolHooks(tool, toolArgs, context, {
          resultType: 'failure',
          textResultForLlm: '',
          error: `Tool ${tool.name} timed out after ${timeoutMs}ms.`,
          toolTelemetry: this.createTelemetry('tool:timeout', tool, context, {
            attempt,
            timeoutMs,
            reason: `Tool ${tool.name} timed out after ${timeoutMs}ms.`,
          }),
        });
      }

      if (attemptResult.kind === 'failure') {
        const message = this.toErrorMessage(attemptResult.error);
        this.emit({
          type: 'tool:failed',
          sessionId: context.sessionId,
          toolCallId: context.toolCallId,
          toolName: tool.name,
          timestamp: Date.now(),
          attempt,
          timeoutMs,
          error: message,
        });

        return this.applyPostToolHooks(tool, toolArgs, context, {
          resultType: 'failure',
          textResultForLlm: '',
          error: message,
          toolTelemetry: this.createTelemetry('tool:failed', tool, context, {
            attempt,
            timeoutMs,
            reason: message,
          }),
        });
      }

      const normalizedResult = this.normalizeToolResult(attemptResult.value);
      this.emit({
        type: 'tool:completed',
        sessionId: context.sessionId,
        toolCallId: context.toolCallId,
        toolName: tool.name,
        timestamp: Date.now(),
        attempt,
        timeoutMs,
      });

      return this.applyPostToolHooks(tool, toolArgs, context, normalizedResult);
    }

    return {
      resultType: 'failure',
      textResultForLlm: '',
      error: `Tool ${tool.name} failed unexpectedly.`,
      toolTelemetry: this.createTelemetry('tool:failed', tool, context, {
        reason: `Tool ${tool.name} failed unexpectedly.`,
      }),
    };
  }

  private async checkPermission<TArgs>(
    tool: SquadTool<TArgs>,
    toolArgs: TArgs,
    context: ToolExecutionContext,
    scope: SquadToolScope,
  ): Promise<SquadToolResultObject | undefined> {
    if (!tool.requiredPermission) {
      return undefined;
    }

    if (!context.onPermissionRequest) {
      return this.createDeniedResult(
        tool,
        context,
        `Tool ${tool.name} requires onPermissionRequest to approve ${tool.requiredPermission} access.`,
      );
    }

    const request: SquadPermissionRequest & Record<string, unknown> = {
      kind: tool.requiredPermission,
      toolCallId: context.toolCallId,
      toolName: tool.name,
      scope: tool.scope ?? scope,
      arguments: toolArgs,
    };

    const permissionResult = await context.onPermissionRequest(request, {
      sessionId: context.sessionId,
    });

    if (permissionResult.kind !== 'approved') {
      return this.createDeniedResult(
        tool,
        context,
        `Permission denied for tool ${tool.name}: ${permissionResult.kind}.`,
      );
    }

    return undefined;
  }

  private validateScope<TArgs>(tool: SquadTool<TArgs>, executionScope: SquadToolScope): string | undefined {
    if (tool.scope === 'global' && executionScope !== 'global') {
      return `Scope violation: tool ${tool.name} requires global scope but was invoked with ${executionScope} scope.`;
    }

    return undefined;
  }

  private async applyPostToolHooks<TArgs>(
    tool: SquadTool<TArgs>,
    toolArgs: TArgs,
    context: ToolExecutionContext,
    result: SquadToolResultObject,
  ): Promise<SquadToolResultObject> {
    const cwd = context.cwd ?? process.cwd();
    const hookOutput = await context.hooks?.onPostToolUse?.({
      timestamp: Date.now(),
      cwd,
      toolName: tool.name,
      toolArgs,
      toolResult: result,
    }, {
      sessionId: context.sessionId,
    });

    return hookOutput?.modifiedResult ?? result;
  }

  private async runAttempt<TArgs>(
    tool: SquadTool<TArgs>,
    toolArgs: TArgs,
    context: ToolExecutionContext,
    timeoutMs: number,
  ): Promise<TimedAttemptResult> {
    return await new Promise<TimedAttemptResult>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        resolve({ kind: 'timeout' });
      }, timeoutMs);

      Promise.resolve(tool.handler(toolArgs, {
        sessionId: context.sessionId,
        toolCallId: context.toolCallId,
        toolName: tool.name,
        arguments: toolArgs,
      }))
        .then((value) => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          resolve({ kind: 'success', value });
        })
        .catch((error: unknown) => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          resolve({ kind: 'failure', error });
        });
    });
  }

  private normalizeToolResult(result: unknown): SquadToolResultObject {
    if (this.isToolResultObject(result)) {
      return result;
    }

    return {
      resultType: 'success',
      textResultForLlm: typeof result === 'string' ? result : JSON.stringify(result),
    };
  }

  private isToolResultObject(result: unknown): result is SquadToolResultObject {
    if (!result || typeof result !== 'object') {
      return false;
    }

    return 'resultType' in result && 'textResultForLlm' in result;
  }

  private createDeniedResult<TArgs>(
    tool: SquadTool<TArgs>,
    context: ToolExecutionContext,
    reason: string,
  ): SquadToolResultObject {
    this.emit({
      type: 'tool:permission_denied',
      sessionId: context.sessionId,
      toolCallId: context.toolCallId,
      toolName: tool.name,
      timestamp: Date.now(),
      error: reason,
    });

    return {
      resultType: 'denied',
      textResultForLlm: '',
      error: reason.startsWith('Permission denied') || reason.startsWith('Scope violation')
        ? reason
        : `Permission denied: ${reason}`,
      toolTelemetry: this.createTelemetry('tool:permission_denied', tool, context, {
        reason,
      }),
    };
  }

  private createTelemetry<TArgs>(
    eventType: ToolExecutionEvent['type'],
    tool: SquadTool<TArgs>,
    context: ToolExecutionContext,
    extras: {
      attempt?: number;
      timeoutMs?: number;
      reason?: string;
    } = {},
  ): ToolExecutionTelemetry {
    return {
      eventType,
      toolName: tool.name,
      toolCallId: context.toolCallId,
      sessionId: context.sessionId,
      timestamp: Date.now(),
      attempt: extras.attempt,
      timeoutMs: extras.timeoutMs,
      reason: extras.reason,
    };
  }

  private toErrorMessage(error: unknown): string {
    if (error instanceof Error) {
      return error.message;
    }

    if (typeof error === 'string') {
      return error;
    }

    return 'Unknown tool execution failure.';
  }

  private emit(event: ToolExecutionEvent): void {
    this.emitEvent?.(event);
  }
}
