export type ClientSurface = 'cli' | 'vscode' | 'jetbrains' | 'github-web' | 'unknown';

export interface ClientCapabilities {
  surface: ClientSurface;
  supportsTaskTool: boolean;
  supportsRunSubagent: boolean;
  supportsSql: boolean;
  supportsBackgroundAgents: boolean;
  supportsStreamingDeltas: boolean;
  supportsMcp: boolean;
}

export interface ClientDetectionOptions {
  toolNames?: string[];
  clientName?: string;
}

const CAPABILITY_MATRIX: Record<ClientSurface, Omit<ClientCapabilities, 'surface'>> = {
  cli: {
    supportsTaskTool: true,
    supportsRunSubagent: false,
    supportsSql: true,
    supportsBackgroundAgents: true,
    supportsStreamingDeltas: true,
    supportsMcp: true,
  },
  vscode: {
    supportsTaskTool: false,
    supportsRunSubagent: true,
    supportsSql: false,
    supportsBackgroundAgents: true,
    supportsStreamingDeltas: false,
    supportsMcp: true,
  },
  jetbrains: {
    supportsTaskTool: false,
    supportsRunSubagent: true,
    supportsSql: false,
    supportsBackgroundAgents: true,
    supportsStreamingDeltas: false,
    supportsMcp: false,
  },
  'github-web': {
    supportsTaskTool: false,
    supportsRunSubagent: false,
    supportsSql: false,
    supportsBackgroundAgents: false,
    supportsStreamingDeltas: false,
    supportsMcp: false,
  },
  unknown: {
    supportsTaskTool: false,
    supportsRunSubagent: false,
    supportsSql: false,
    supportsBackgroundAgents: false,
    supportsStreamingDeltas: false,
    supportsMcp: false,
  },
};

export function detectClientSurface(options: ClientDetectionOptions = {}): ClientSurface {
  const clientName = options.clientName?.toLowerCase() ?? '';
  const toolNames = new Set((options.toolNames ?? []).map((name) => name.toLowerCase()));

  if (toolNames.has('task')) {
    return 'cli';
  }

  if (toolNames.has('runsubagent') || toolNames.has('agent')) {
    if (clientName.includes('jetbrains')) {
      return 'jetbrains';
    }
    return 'vscode';
  }

  if (clientName.includes('jetbrains')) {
    return 'jetbrains';
  }

  if (clientName.includes('github') || clientName.includes('github.com') || clientName.includes('web')) {
    return 'github-web';
  }

  return 'unknown';
}

export function getClientCapabilities(surface: ClientSurface): ClientCapabilities {
  return {
    surface,
    ...CAPABILITY_MATRIX[surface],
  };
}

export function detectClientCapabilities(options: ClientDetectionOptions = {}): ClientCapabilities {
  return getClientCapabilities(detectClientSurface(options));
}