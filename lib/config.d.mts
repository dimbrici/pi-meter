export const CONFIG_FILE: string;
export const CONFIG_KEYS: readonly string[];

export function configPaths(env: NodeJS.ProcessEnv, agentDir: string, home: string): string[];
export function readConfig(paths: readonly string[], readFile: (path: string) => string): Record<string, string>;
