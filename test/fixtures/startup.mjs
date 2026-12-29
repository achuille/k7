import assert from 'node:assert/strict';

// Each boot test runs in a separate Node process with the normal module URL.
export function isolate(t){
  const keys=['K7_PYTHON','K7_YTM_TRIMS','K7_MEMORY','K7_YTM_WARM','MUSIC_CATALOG_FILE','DISCORD_TOKEN',
    'SOUNDCLOUD_CLIENT_ID','SOUNDCLOUD_CLIENT_SECRET'];
  const env=new Map(keys.map(k=>[k,process.env[k]]));
  for(const key of keys)delete process.env[key];
  t.after(()=>{
    for(const [key,value] of env)if(value===undefined)delete process.env[key];else process.env[key]=value;
  });
  const before=new Set(process.listeners('SIGTERM'));
  return ()=>{
    const [shutdown]=process.listeners('SIGTERM').filter(fn=>!before.has(fn));
    assert.ok(shutdown);
    for(const signal of ['SIGINT','SIGTERM'])process.off(signal,shutdown);
    return shutdown;
  };
}
