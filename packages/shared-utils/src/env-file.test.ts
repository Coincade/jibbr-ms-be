import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveServiceEnvPath, serviceEnvFileName } from './env-file';

describe('service env file', () => {
  it('keeps local dev on .env', () => {
    expect(serviceEnvFileName({})).toBe('.env');
    expect(serviceEnvFileName({ JIBBR_ENV: 'development' })).toBe('.env');
  });

  it('selects staging and production files', () => {
    expect(serviceEnvFileName({ JIBBR_ENV: 'staging' })).toBe('.env.staging');
    expect(serviceEnvFileName({ JIBBR_ENV: 'production' })).toBe('.env.production');
    expect(serviceEnvFileName({ JIBBR_ENV: 'prod' })).toBe('.env.production');
  });

  it('lets an explicit file name win', () => {
    expect(serviceEnvFileName({ JIBBR_ENV: 'staging', JIBBR_ENV_FILE: '.env.custom' })).toBe('.env.custom');
  });

  it('resolves the file inside the service directory', () => {
    expect(resolveServiceEnvPath('/svc', { JIBBR_ENV: 'staging' })).toBe(path.resolve('/svc', '.env.staging'));
  });

  it('rejects an unknown mode', () => {
    expect(() => serviceEnvFileName({ JIBBR_ENV: 'qa' })).toThrow(/Unknown JIBBR_ENV/);
  });
});
