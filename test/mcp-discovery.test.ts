import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  getMcpConfigSearchPaths,
  getMcpFallbackSuggestions,
  loadMcpConfig,
  normalizeMcpServers,
} from '../packages/squad-sdk/src/adapter/mcp-config.js';

describe('MCP config discovery', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'squad-mcp-discovery-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('prioritizes explicit override path before repo, workspace, and user defaults', () => {
    const paths = getMcpConfigSearchPaths({
      repoRoot: join(root, 'repo'),
      workspaceRoot: join(root, 'workspace'),
      overridePath: './custom/mcp.json',
    });

    expect(paths[0]).toBe(join(root, 'repo', 'custom', 'mcp.json'));
    expect(paths).toContain(join(root, 'repo', '.copilot', 'mcp-config.json'));
    expect(paths).toContain(join(root, 'workspace', '.vscode', 'mcp.json'));
  });

  it('loads the first valid config and normalizes missing tools to wildcard', () => {
    const repoRoot = join(root, 'repo');
    mkdirSync(join(repoRoot, '.copilot'), { recursive: true });
    writeFileSync(join(repoRoot, '.copilot', 'mcp-config.json'), JSON.stringify({
      mcpServers: {
        github: {
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-github'],
        },
      },
    }));

    const result = loadMcpConfig({ repoRoot });

    expect(result.path).toBe(join(repoRoot, '.copilot', 'mcp-config.json'));
    expect(result.warnings).toEqual([]);
    expect(result.mcpServers.github).toMatchObject({
      type: 'local',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      tools: ['*'],
    });
  });

  it('skips invalid JSON and records a warning instead of crashing', () => {
    const repoRoot = join(root, 'repo');
    const workspaceRoot = join(root, 'workspace');
    mkdirSync(join(repoRoot, '.copilot'), { recursive: true });
    mkdirSync(join(workspaceRoot, '.vscode'), { recursive: true });

    writeFileSync(join(repoRoot, '.copilot', 'mcp-config.json'), '{not-json');
    writeFileSync(join(workspaceRoot, '.vscode', 'mcp.json'), JSON.stringify({
      mcpServers: {
        azure: {
          type: 'http',
          url: 'https://example.invalid/mcp',
          headers: { Authorization: 'Bearer token' },
          tools: ['deployments.list'],
        },
      },
    }));

    const result = loadMcpConfig({ repoRoot, workspaceRoot });

    expect(result.path).toBe(join(workspaceRoot, '.vscode', 'mcp.json'));
    expect(result.warnings[0]?.message).toContain('Invalid JSON');
    expect(result.mcpServers.azure).toMatchObject({
      type: 'http',
      url: 'https://example.invalid/mcp',
      tools: ['deployments.list'],
    });
  });

  it('drops invalid server entries while preserving valid ones', () => {
    const warnings: Array<{ path: string; message: string }> = [];
    const normalized = normalizeMcpServers({
      valid: {
        command: 'node',
        args: ['server.js'],
        tools: ['alpha'],
      },
      invalid: {
        cwd: '/tmp/no-command-or-url',
      },
    }, 'inline', warnings);

    expect(Object.keys(normalized)).toEqual(['valid']);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toContain('missing both "command" and "url"');
  });

  it('returns sensible fallback suggestions for known MCP ecosystems', () => {
    expect(getMcpFallbackSuggestions('github')).toEqual(['gh issue list', 'gh pr list']);
    expect(getMcpFallbackSuggestions('azure-devops')).toEqual([
      'az account show',
      'az devops configure --list',
    ]);
    expect(getMcpFallbackSuggestions('custom-server')[0]).toContain('Continue without MCP features');
  });
});
