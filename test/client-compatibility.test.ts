import { describe, expect, it } from 'vitest';

import {
  detectClientCapabilities,
  detectClientSurface,
  getClientCapabilities,
} from '../packages/squad-sdk/src/platform/client-compatibility.js';

describe('client compatibility detection', () => {
  it('detects CLI when the task tool is available', () => {
    expect(detectClientSurface({ toolNames: ['task', 'read_agent'] })).toBe('cli');
  });

  it('detects VS Code when runSubagent is available', () => {
    expect(detectClientSurface({ toolNames: ['runSubagent', 'read_file'] })).toBe('vscode');
  });

  it('detects JetBrains from client name even when using subagents', () => {
    expect(detectClientSurface({ toolNames: ['runSubagent'], clientName: 'JetBrains Copilot' })).toBe('jetbrains');
  });

  it('detects GitHub web from client metadata when no orchestration tools are exposed', () => {
    expect(detectClientSurface({ clientName: 'GitHub.com Chat' })).toBe('github-web');
  });

  it('returns unknown when nothing matches', () => {
    expect(detectClientSurface({ toolNames: ['read_file'] })).toBe('unknown');
  });
});

describe('client capabilities', () => {
  it('maps CLI to full capabilities including SQL and streaming deltas', () => {
    expect(getClientCapabilities('cli')).toEqual({
      surface: 'cli',
      supportsTaskTool: true,
      supportsRunSubagent: false,
      supportsSql: true,
      supportsBackgroundAgents: true,
      supportsStreamingDeltas: true,
      supportsMcp: true,
    });
  });

  it('maps VS Code to runSubagent support without SQL', () => {
    const capabilities = detectClientCapabilities({ toolNames: ['runSubagent'] });
    expect(capabilities).toMatchObject({
      surface: 'vscode',
      supportsTaskTool: false,
      supportsRunSubagent: true,
      supportsSql: false,
      supportsStreamingDeltas: false,
      supportsMcp: true,
    });
  });

  it('maps GitHub web to a constrained surface', () => {
    expect(getClientCapabilities('github-web')).toMatchObject({
      supportsTaskTool: false,
      supportsRunSubagent: false,
      supportsBackgroundAgents: false,
      supportsMcp: false,
    });
  });
});
