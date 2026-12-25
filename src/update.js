import { execFile } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const release = async binary => (await exec(binary, ['--version'], { timeout: 20000 })).stdout.trim();
const newer = (a, b) => a.split('.').map(Number).reduce((r, n, i) => r || n - (Number(b.split('.')[i]) || 0), 0) > 0;

// YouTube and SoundCloud change more often than K7 is released. Install the current
// yt-dlp beside the bundled one and switch only after it starts correctly.
export async function refreshExtractor(root, { install = pipInstall, env = process.env } = {}) {
  const dir = join(root, String(Date.now()));
  try {
    const current = await release('yt-dlp');
    const binary = await install(dir);
    const latest = await release(binary);
    if (!/^\d{4}\.\d+\.\d+/.test(latest) || !newer(latest, current)) {
      await rm(dir, { recursive: true, force: true });
      return current;
    }
    env.PATH = join(binary, '..') + ':' + env.PATH;
    console.log('yt-dlp updated', current, latest);
    return latest;
  } catch (err) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    console.warn('yt-dlp update skipped', err.code ?? err.name);
  }
}

async function pipInstall(dir) {
  await exec('python3', ['-m', 'venv', dir], { timeout: 120000 });
  await exec(join(dir, 'bin/pip'), ['install', '--no-cache-dir', '--disable-pip-version-check', '--only-binary=:all:', 'yt-dlp[default]'], { timeout: 300000, maxBuffer: 4 << 20 });
  return join(dir, 'bin/yt-dlp');
}
