import {rm} from 'node:fs/promises'
import {join} from 'node:path'
import {fetchJson} from './discovery.js'
import {run} from './metadata.js'

release = (binary) -> (await run binary,['--version'],{timeout:20000}).stdout.trim()
newer = (a,b) -> /^\d{4}(?:\.\d+){2,3}$/.test(a) and a.localeCompare(b,'en',{numeric:true})>0
pipInstall = (dir,current) ->
  {info} = await fetchJson 'https://pypi.org/pypi/yt-dlp/json',AbortSignal.timeout(10000)
  return unless newer info?.version,current
  await run 'python3',['-m','venv',dir],{timeout:120000}
  args = ['install','--no-cache-dir','--disable-pip-version-check','--only-binary=:all:','yt-dlp[default]']
  await run join(dir,'bin/pip'),args,{timeout:300000,maxBuffer:4<<20}
  join dir,'bin/yt-dlp'

# The registry only decides whether to check. Test the actual binary before switching.
export refreshExtractor = (root,{install=pipInstall,env=process.env}={}) ->
  dir = join root,crypto.randomUUID()
  try
    current = await release 'yt-dlp'
    return current unless binary = await install dir,current
    if newer latest = await release(binary),current
      env.PATH = join(binary,'..')+':'+env.PATH
      console.log 'yt-dlp updated',current,latest
      return latest
    await rm dir,{recursive:true,force:true}
    current
  catch err
    await rm(dir,{recursive:true,force:true}).catch(->)
    console.warn 'yt-dlp update skipped',err.code or err.name
