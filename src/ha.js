import { readFileSync, existsSync } from 'node:fs';
import { Agent, setGlobalDispatcher } from 'undici';
import { refreshExtractor } from './update.js';
const { discord_token, update_extractor = true } = JSON.parse(readFileSync('/data/options.json','utf8'));
const path = '/data/discord_token';
process.env.K7_YTM_TRIMS = '/data/ytmusic-cuts.sqlite';
process.env.K7_YTM_WARM = '1';
process.env.K7_PYTHON = '/opt/k7-venv/bin/python';
process.env.MUSIC_LIBRARY = '/config/music';
process.env.K7_MEMORY = '/data/recordings.json';
process.env.DISCORD_TOKEN = discord_token || (existsSync(path) ? readFileSync(path,'utf8').trim() : '');
setGlobalDispatcher(new Agent({keepAliveTimeout:60000,keepAliveMaxTimeout:90000,connections:6}));
for (const host of ['music','www','music','www']) {
  void fetch('https://'+host+'.youtube.com/generate_204',{redirect:'error',signal:AbortSignal.timeout(2000)}).catch(()=>{});
}
await import('./bot.js');
if (update_extractor) {
  const refresh = () => refreshExtractor('/opt/k7-extractor');
  setTimeout(refresh, 15000).unref();
  setInterval(refresh, 24 * 60 * 60 * 1000).unref();
}
