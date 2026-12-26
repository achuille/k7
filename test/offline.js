// Preload before the application (including its HTTP clients) in every test worker.
import childProcess, { ChildProcess } from 'node:child_process';
import { Socket as Datagram } from 'node:dgram';
import dns from 'node:dns';
import { syncBuiltinESMExports } from 'node:module';
import { Socket } from 'node:net';
import { basename } from 'node:path';

delete process.env.DISCORD_TOKEN;
delete process.env.MUSIC_LIBRARY;
delete process.env.K7_MEMORY;

// Catalog fallbacks deliberately catch request failures. A missed mock must still
// fail the worker even if the caller recovers or the test has already finished.
let attempt;
function blocked(operation) {
  const error = new Error('Offline test attempted ' + operation);
  attempt ??= error;
  throw error;
}
process.on('exit', () => {
  if (!attempt) return;
  console.error(attempt);
  process.exitCode = 1;
});

globalThis.fetch = async () => blocked('fetch');
Socket.prototype.connect = () => blocked('a network connection');
Datagram.prototype.connect = Datagram.prototype.send = () => blocked('a datagram');
for (const api of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
  for (const method of Object.keys(api)) {
    if (/^(lookup|resolve|reverse)/.test(method)) api[method] = () => blocked('DNS ' + method);
  }
}
// K7 can also contact providers through external tools. Local FFmpeg pipes,
// version probes and the --simulate test on a JSON fixture stay usable.
function checkProgram(file, args = []) {
  const name = basename(file);
  if (name === 'yt-dlp' && (args.includes('--version') ||
    (args.includes('--simulate') && args.includes('--load-info-json') && args.includes('--no-check-formats')))) return;
  if (['curl','yt-dlp','pip'].includes(name)) blocked(name);
}
const spawn = ChildProcess.prototype.spawn;
ChildProcess.prototype.spawn = function (options) {
  checkProgram(options.file, options.args);
  return spawn.call(this, options);
};
for (const method of ['spawnSync','execFileSync']) {
  const run = childProcess[method];
  childProcess[method] = function (file, args, options) {
    checkProgram(file, args);
    return run(file, args, options);
  };
}
syncBuiltinESMExports();
