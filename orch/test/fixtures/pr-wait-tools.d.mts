import type { ToolResult } from '../../src/exec.ts';

export function prWaitTool(tool: 'bd' | 'gh', args: readonly string[], dir: string): ToolResult;
