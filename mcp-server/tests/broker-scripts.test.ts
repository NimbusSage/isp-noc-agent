import { describe, it, expect } from 'vitest';
import { findScript, loadManifest, manifestPath, runScript, scriptAllowed, validateArgs } from '../src/broker/scripts.js';

const manifest = loadManifest(manifestPath({} as NodeJS.ProcessEnv));

describe('script manifest', () => {
  it('loads the repo manifest and names each script with a minimum role', () => {
    expect(manifestPath({} as NodeJS.ProcessEnv).endsWith('scripts/broker_scripts.json')).toBe(true);
    expect(manifest.scripts.map((s) => s.name).sort()).toEqual(['mymate-dev', 'path-analyzer', 'rain-fade-readiness', 'wave-read']);
    for (const spec of manifest.scripts) {
      expect(spec.argv.length).toBeGreaterThan(0);
      expect(['viewer', 'tech', 'lead']).toContain(spec.min_role);
    }
    expect(findScript(manifest, 'nope')).toBeNull();
  });

  it('refuses a script below the caller role and allows it at or above', () => {
    const pathAnalyzer = findScript(manifest, 'path-analyzer')!;
    expect(scriptAllowed('tech', pathAnalyzer).ok).toBe(true);
    expect(scriptAllowed('lead', pathAnalyzer).ok).toBe(true);
    expect(scriptAllowed('viewer', pathAnalyzer).ok).toBe(false);
    expect(scriptAllowed('unmanaged', pathAnalyzer).ok).toBe(true);
  });
});

describe('argument validation', () => {
  const spec = findScript(manifest, 'path-analyzer')!;

  it('builds argv from the manifest only', () => {
    const result = validateArgs(spec, { tower: '10.0.0.1', fiber: '10.0.0.2', 'no-btest': true });
    expect(result.ok).toBe(true);
    expect(result.argv).toEqual(['--tower', '10.0.0.1', '--fiber', '10.0.0.2', '--no-btest']);
  });

  it('refuses an unknown argument, a missing required one and an injected flag', () => {
    expect(validateArgs(spec, {})).toMatchObject({ ok: false, error: 'tower is required' });
    expect(validateArgs(spec, { tower: '10.0.0.1', shell: 'x' })).toMatchObject({ ok: false, error: 'unknown argument: shell' });
    expect(validateArgs(spec, { tower: '--help' }).ok).toBe(false);
    expect(validateArgs(spec, { tower: '10.0.0.1', network: '-rf' }).ok).toBe(false);
  });

  it('checks types and bounds', () => {
    expect(validateArgs(spec, { tower: '10.0.0.300' }).ok).toBe(false);
    expect(validateArgs(spec, { tower: '10.0.0.1', duration: 5 })).toMatchObject({ ok: true });
    expect(validateArgs(spec, { tower: '10.0.0.1', duration: 600 }).ok).toBe(false);
    expect(validateArgs(spec, { tower: '10.0.0.1', duration: '5; rm -rf /' }).ok).toBe(false);
    expect(validateArgs(spec, { tower: '10.0.0.1', budget: 120.5 }).ok).toBe(true);
    expect(validateArgs(spec, { tower: '10.0.0.1', network: 'x'.repeat(80) }).ok).toBe(false);
  });

  it('does not start anything when validation fails', async () => {
    const waveRead = findScript(manifest, 'wave-read')!;
    const result = await runScript(waveRead, {});
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBeNull();
    expect(result.durationMs).toBe(0);
    expect(result.error).toBe('url is required');
  });
});
