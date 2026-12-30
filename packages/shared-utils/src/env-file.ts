import path from 'node:path';

/** Which dotenv file a service should load. Local dev stays on `.env`. */
export function serviceEnvFileName(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.JIBBR_ENV_FILE?.trim();
  if (explicit) return explicit;

  const mode = env.JIBBR_ENV?.trim().toLowerCase() ?? '';
  if (!mode || mode === 'local' || mode === 'dev' || mode === 'development') return '.env';
  if (mode === 'staging') return '.env.staging';
  if (mode === 'production' || mode === 'prod') return '.env.production';
  throw new Error(`Unknown JIBBR_ENV "${env.JIBBR_ENV}". Use staging or production.`);
}

export function resolveServiceEnvPath(serviceRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  const name = serviceEnvFileName(env);
  return path.isAbsolute(name) ? name : path.resolve(serviceRoot, name);
}
