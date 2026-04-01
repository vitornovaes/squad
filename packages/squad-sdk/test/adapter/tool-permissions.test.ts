import { describe, expect, it, vi } from 'vitest';
import type { SquadPermissionRequest, SquadTool } from '../../src/adapter/types.js';
import { ToolExecutor, type ToolExecutionEvent } from '../../src/adapter/tool-executor.js';

function createExecutor(events: ToolExecutionEvent[] = []) {
  return new ToolExecutor({
    defaultTimeoutMs: 250,
    emitEvent: (event) => events.push(event),
  });
}

describe('ToolExecutor — permission validation', () => {
  it('allows a tool when the permission handler approves the request', async () => {
    const permissionHandler = vi.fn().mockReturnValue({ kind: 'approved' });
    const executor = createExecutor();
    const tool: SquadTool = {
      name: 'read_allowed',
      requiredPermission: 'read',
      handler: async () => 'allowed',
    };

    const result = await executor.executeTool(tool, {}, {
      sessionId: 's-perm-allow',
      toolCallId: 'call-perm-allow',
      onPermissionRequest: permissionHandler,
    });

    expect(result.resultType).toBe('success');
    expect(permissionHandler).toHaveBeenCalledTimes(1);
  });

  it('denies a tool when the permission handler rejects the request', async () => {
    const events: ToolExecutionEvent[] = [];
    const permissionHandler = vi.fn().mockReturnValue({ kind: 'denied-interactively-by-user' });
    const executor = createExecutor(events);
    const tool: SquadTool = {
      name: 'write_denied',
      requiredPermission: 'write',
      handler: async () => 'should-not-run',
    };

    const result = await executor.executeTool(tool, {}, {
      sessionId: 's-perm-deny',
      toolCallId: 'call-perm-deny',
      onPermissionRequest: permissionHandler,
    });

    expect(result.resultType).toBe('denied');
    expect(result.error).toContain('Permission denied');
    expect(result.toolTelemetry).toMatchObject({
      eventType: 'tool:permission_denied',
      toolName: 'write_denied',
      toolCallId: 'call-perm-deny',
      sessionId: 's-perm-deny',
    });
    expect(events.map((event) => event.type)).toContain('tool:permission_denied');
  });

  it('denies gracefully when a permissioned tool runs without a permission handler', async () => {
    const executor = createExecutor();
    const tool: SquadTool = {
      name: 'read_without_handler',
      requiredPermission: 'read',
      handler: async () => 'never',
    };

    const result = await executor.executeTool(tool, {}, {
      sessionId: 's-perm-missing',
      toolCallId: 'call-perm-missing',
    });

    expect(result.resultType).toBe('denied');
    expect(result.error).toContain('requires onPermissionRequest');
  });

  it('passes tool metadata into the permission request', async () => {
    const permissionHandler = vi.fn().mockReturnValue({ kind: 'approved' });
    const executor = createExecutor();
    const tool: SquadTool = {
      name: 'metadata_tool',
      requiredPermission: 'mcp',
      scope: 'global',
      handler: async () => 'ok',
    };

    await executor.executeTool(tool, { repo: 'bradygaster/squad' }, {
      sessionId: 's-perm-meta',
      toolCallId: 'call-perm-meta',
      onPermissionRequest: permissionHandler,
      scope: 'global',
    });

    const request = permissionHandler.mock.calls[0]?.[0] as SquadPermissionRequest & Record<string, unknown>;
    expect(request.kind).toBe('mcp');
    expect(request.toolCallId).toBe('call-perm-meta');
    expect(request.toolName).toBe('metadata_tool');
    expect(request.scope).toBe('global');
  });

  it('lets a pre-tool hook deny execution before permission checks run', async () => {
    const permissionHandler = vi.fn().mockReturnValue({ kind: 'approved' });
    const executor = createExecutor();
    const tool: SquadTool = {
      name: 'prehook_denied',
      requiredPermission: 'read',
      handler: async () => 'never',
    };

    const result = await executor.executeTool(tool, {}, {
      sessionId: 's-prehook-deny',
      toolCallId: 'call-prehook-deny',
      onPermissionRequest: permissionHandler,
      hooks: {
        onPreToolUse: () => ({
          permissionDecision: 'deny',
          permissionDecisionReason: 'blocked by policy hook',
        }),
      },
    });

    expect(result.resultType).toBe('denied');
    expect(result.error).toContain('blocked by policy hook');
    expect(permissionHandler).not.toHaveBeenCalled();
  });

  it('lets a pre-tool hook modify arguments before tool execution', async () => {
    const executor = createExecutor();
    const tool: SquadTool<{ path: string }> = {
      name: 'arg_modifier',
      handler: async (args) => args.path,
    };

    const result = await executor.executeTool(tool, { path: 'before.txt' }, {
      sessionId: 's-arg-mod',
      toolCallId: 'call-arg-mod',
      hooks: {
        onPreToolUse: () => ({ modifiedArgs: { path: 'after.txt' } }),
      },
    });

    expect(result.resultType).toBe('success');
    expect(result.textResultForLlm).toBe('after.txt');
  });

  it('denies a global-scope tool from a session-scoped execution context', async () => {
    const executor = createExecutor();
    const tool: SquadTool = {
      name: 'global_tool',
      scope: 'global',
      handler: async () => 'never',
    };

    const result = await executor.executeTool(tool, {}, {
      sessionId: 's-scope-deny',
      toolCallId: 'call-scope-deny',
      scope: 'session',
    });

    expect(result.resultType).toBe('denied');
    expect(result.error).toContain('Scope violation');
    expect(result.toolTelemetry).toMatchObject({
      eventType: 'tool:permission_denied',
      toolName: 'global_tool',
      toolCallId: 'call-scope-deny',
      sessionId: 's-scope-deny',
    });
  });

  it('allows a session-scoped tool inside a session-scoped execution context', async () => {
    const executor = createExecutor();
    const tool: SquadTool = {
      name: 'session_tool',
      scope: 'session',
      handler: async () => 'session-ok',
    };

    const result = await executor.executeTool(tool, {}, {
      sessionId: 's-scope-allow-session',
      toolCallId: 'call-scope-allow-session',
      scope: 'session',
    });

    expect(result.resultType).toBe('success');
    expect(result.textResultForLlm).toBe('session-ok');
  });

  it('allows a global-scope tool inside a global execution context', async () => {
    const executor = createExecutor();
    const tool: SquadTool = {
      name: 'global_tool_allowed',
      scope: 'global',
      handler: async () => 'global-ok',
    };

    const result = await executor.executeTool(tool, {}, {
      sessionId: 's-scope-allow-global',
      toolCallId: 'call-scope-allow-global',
      scope: 'global',
    });

    expect(result.resultType).toBe('success');
    expect(result.textResultForLlm).toBe('global-ok');
  });

  it('emits a permission denied event instead of throwing on scope violations', async () => {
    const events: ToolExecutionEvent[] = [];
    const executor = createExecutor(events);
    const tool: SquadTool = {
      name: 'scope_event_tool',
      scope: 'global',
      handler: async () => 'never',
    };

    const result = await executor.executeTool(tool, {}, {
      sessionId: 's-scope-event',
      toolCallId: 'call-scope-event',
      scope: 'session',
    });

    expect(result.resultType).toBe('denied');
    expect(events.some((event) => event.type === 'tool:permission_denied')).toBe(true);
  });

  it('lets a post-tool hook modify the final allowed result', async () => {
    const executor = createExecutor();
    const tool: SquadTool = {
      name: 'post_tool_modifier',
      handler: async () => 'original',
    };

    const result = await executor.executeTool(tool, {}, {
      sessionId: 's-post-hook',
      toolCallId: 'call-post-hook',
      hooks: {
        onPostToolUse: () => ({
          modifiedResult: {
            resultType: 'success',
            textResultForLlm: 'modified',
          },
        }),
      },
    });

    expect(result.resultType).toBe('success');
    expect(result.textResultForLlm).toBe('modified');
  });

  it('prefixes nonstandard denial reasons consistently', async () => {
    const executor = createExecutor();
    const tool: SquadTool = {
      name: 'prefixed_deny',
      handler: async () => 'never',
    };

    const result = await executor.executeTool(tool, {}, {
      sessionId: 's-prefixed-deny',
      toolCallId: 'call-prefixed-deny',
      hooks: {
        onPreToolUse: () => ({
          permissionDecision: 'deny',
          permissionDecisionReason: 'custom policy refusal',
        }),
      },
    });

    expect(result.resultType).toBe('denied');
    expect(result.error).toBe('Permission denied: custom policy refusal');
  });
});
