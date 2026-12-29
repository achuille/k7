import {readFileSync,existsSync} from 'node:fs'
import {Agent,setGlobalDispatcher} from 'undici'
import {refreshExtractor} from './update.js'

{discord_token,update_extractor=true} = JSON.parse readFileSync '/data/options.json','utf8'
path = '/data/discord_token'
process.env.K7_YTM_TRIMS = '/data/ytmusic-cuts.sqlite'
process.env.K7_YTM_WARM = '1'
process.env.K7_PYTHON = '/opt/k7-venv/bin/python'
process.env.K7_MEMORY = '/data/recordings.json'
process.env.DISCORD_TOKEN = discord_token or (if existsSync(path) then readFileSync(path,'utf8').trim() else '')
setGlobalDispatcher new Agent {keepAliveTimeout:60000,keepAliveMaxTimeout:90000,connections:6}
for host in ['music','www','music','www']
  fetch("https://#{host}.youtube.com/generate_204",{redirect:'error',signal:AbortSignal.timeout(2000)}).catch(->)
{shutdownSignal} = await import('./bot.js')
if update_extractor
  refresh = -> refreshExtractor '/opt/k7-extractor',{signal:shutdownSignal}
  setTimeout(refresh,15000).unref()
  setInterval(refresh,24*60*60*1000).unref()
