import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import type {
  SquadMCPServerConfig,
  SquadMCPLocalServerConfig,
  SquadMCPRemoteServerConfig,
} from './types.js';

export interface McpConfigDiscoveryOptions {
  repoRoot?: string;
  workspaceRoot?: string;
  overridePath?: string;
}

export interface McpConfigWarning {
  path: string;
  message: string;
}

export interface McpConfigLoadResult {
  path?: string;
  mcpServers: Record<string, SquadMCPServerConfig>;
  warnings: McpConfigWarning[];
}

interface RawMcpConfig {
  mcpServers?: Record<string, Record<string, unknown>>;
}

export function getMcpConfigSearchPaths(options: McpConfigDiscoveryOptions = {}): string[] {
  const paths: string[] = [];

  if (options.overridePath) {
    paths.push(resolveConfigPath(options.overridePath, options.repoRoot ?? options.workspaceRoot));
  }

  if (options.repoRoot) {
    paths.push(join(options.repoRoot, '.copilot', 'mcp-config.json'));
  }

  if (options.workspaceRoot) {
    paths.push(join(options.workspaceRoot, '.vscode', 'mcp.json'));
  }

  paths.push(join(homedir(), '.copilot', 'mcp-config.json'));

  return [...new Set(paths)];
}

export function loadMcpConfig(options: McpConfigDiscoveryOptions = {}): McpConfigLoadResult {
  const warnings: McpConfigWarning[] = [];

  for (const path of getMcpConfigSearchPaths(options)) {
    if (!existsSync(path)) {
      continue;
    }

    let rawContent: string;
    try {
      rawContent = readFileSync(path, 'utf8');
    } catch (error) {
      warnings.push({
        path,
        message: `Failed to read MCP config: ${toMessage(error)}`,
      });
      continue;
    }

    let parsed: RawMcpConfig;
    try {
      parsed = JSON.parse(rawContent) as RawMcpConfig;
    } catch (error) {
      warnings.push({
        path,
        message: `Invalid JSON in MCP config: ${toMessage(error)}`,
      });
      continue;
    }

    const normalized = normalizeMcpServers(parsed.mcpServers ?? {}, path, warnings);
    return {
      path,
      mcpServers: normalized,
      warnings,
    };
  }

  return {
    mcpServers: {},
    warnings,
  };
}

export function normalizeMcpServers(
  servers: Record<string, Record<string, unknown>>,
  sourcePath = 'inline',
  warnings: McpConfigWarning[] = [],
): Record<string, SquadMCPServerConfig> {
  const normalized: Record<string, SquadMCPServerConfig> = {};

  for (const [name, config] of Object.entries(servers)) {
    if (!config || typeof config !== 'object') {
      warnings.push({
        path: sourcePath,
        message: `Skipping MCP server "${name}" because its config is not an object.`,
      });
      continue;
    }

    const tools = normalizeTools(config.tools);
    const timeout = typeof config.timeout === 'number' ? config.timeout : undefined;
    const type = typeof config.type === 'string' ? config.type : undefined;

    if (typeof config.url === 'string') {
      normalized[name] = {
        type: type === 'sse' ? 'sse' : 'http',
        url: config.url,
        headers: isRecord(config.headers) ? stringRecord(config.headers) : undefined,
        timeout,
        tools,
      } satisfies SquadMCPRemoteServerConfig;
      continue;
    }

    if (typeof config.command === 'string') {
      normalized[name] = {
        type: type === 'stdio' ? 'stdio' : 'local',
        command: config.command,
        args: Array.isArray(config.args) ? config.args.map(String) : [],
        env: isRecord(config.env) ? stringRecord(config.env) : undefined,
        cwd: typeof config.cwd === 'string' ? config.cwd : undefined,
        timeout,
        tools,
      } satisfies SquadMCPLocalServerConfig;
      continue;
    }

    warnings.push({
      path: sourcePath,
      message: `Skipping MCP server "${name}" because it is missing both "command" and "url".`,
    });
  }

  return normalized;
}

export function getMcpFallbackSuggestions(serverName: string): string[] {
  const lower = serverName.toLowerCase();

  if (lower.includes('github')) {
    return ['gh issue list', 'gh pr list'];
  }

  if (lower.includes('azure')) {
    return ['az account show', 'az devops configure --list'];
  }

  if (lower.includes('trello')) {
    return ['Use Trello REST API tooling or configure a Trello MCP server.'];
  }

  return ['Continue without MCP features or configure a compatible MCP server.'];
}

function normalizeTools(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return ['*'];
  }

  const tools = value
    .map((entry) => String(entry).trim())
    .filter((entry) => entry.length > 0);

  return tools.length > 0 ? tools : ['*'];
}

function resolveConfigPath(configPath: string, baseDir?: string): string {
  if (isAbsolute(configPath) || !baseDir) {
    return configPath;
  }

  return join(baseDir, configPath);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringRecord(value: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, String(entry)]),
  );
}

function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}