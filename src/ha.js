import { readFileSync, existsSync } from 'node:fs';
import { Agent, setGlobalDispatcher } from 'undici';
const { discord_token } = JSON.parse(readFileSync('/data/options.json','utf8'));
const path = '/data/discord_token';
process.env.MUSIC_LIBRARY = '/config/music';
process.env.DISCORD_TOKEN = discord_token || (existsSync(path) ? readFileSync(path,'utf8').trim() : '');
setGlobalDispatcher(new Agent({keepAliveTimeout:60000,keepAliveMaxTimeout:90000,connections:6}));
for (const host of ['music','www','music','www']) {
  void fetch('https://'+host+'.youtube.com/generate_204',{redirect:'error',signal:AbortSignal.timeout(2000)}).catch(()=>{});
}
await import('./bot.js');
