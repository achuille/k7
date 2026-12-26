import {Routes,ApplicationCommandOptionType as Option} from 'discord.js'
position = {type:Option.String,name:'position',description:'Where to add it',choices:[{name:'End of queue',value:'end'},{name:'Play next',value:'next'}]}
defs = [
  ['play', 'Play a track, album, artist or playlist', 'Song, album, artist or link · e.g. Ninajirachi iPod Touch'],
  ['album', 'Play an album in order', 'Album name or link · e.g. underscores Wallsocket'],
  ['artist', 'Play up to ten top songs', 'Artist name or link · e.g. Kraftwerk'],
  ['playlist', 'Play a public playlist', 'Spotify, Apple Music, YouTube or SoundCloud playlist link'],
  ['skip', 'Skip the current song'], ['stop', 'Stop playback and clear the queue'],
  ['join', 'Bring the player to your voice channel'], ['pause', 'Pause playback'],
  ['resume', 'Resume playback or reconnect an interrupted queue'], ['queue', 'Browse the shared queue privately'],
  ['shuffle', 'Shuffle upcoming songs without moving tracks on hold'], ['clear', 'Review and clear all upcoming and held tracks'],
  ['nowplaying', 'Show the current track and player'], ['history', 'Privately browse the last 20 tracks and add one again'],
  ['status', 'Toggle the track title in the voice channel status'],
]
export commands = new Map
for [name,description,hint] in defs
  input = if name is 'playlist' then 'link' else 'query'
  query = {name:input,type:Option.String,description:hint,autocomplete:input is 'query',required:true,max_length:2048}
  commands.set name,{name,description,type:1,contexts:[0],integration_types:[0],options:(if hint then [query,position] else [])}
signature = (c) ->
  options = for o in c.options or []
    [o.name,o.description,o.type,!!o.required,!!o.autocomplete,o.max_length,o.min_length,o.choices?.map((v) -> [v.name,v.value])]
  JSON.stringify [c.name,c.description,c.type ? 1,c.contexts,c.integration_types ? [0],!!c.nsfw,options]
export syncCommands = (app,specs=commands.values()) ->
  route = Routes.applicationCommands app.id
  old = await app.client.rest.get route
  current = new Set old.map(signature)
  desired = Array.from specs,(s) -> s.toJSON?() ? s
  changes = desired.filter (data) -> not current.has signature(data)
  await app.commands.create {...data,integration_types:data.integration_types ? [0]} for data in changes
  # Retire only K7's old slash command. Leave context menus and other commands alone.
  retired = (c) -> c.name is 'diagnostic' and (c.type ? 1) is 1
  return changes.length if desired.some(retired) or not old.some(retired)
  await app.commands.delete c.id for c in old when retired c
  remaining = await app.client.rest.get route
  throw Error('Retired command still registered.') if remaining.some retired
  changes.length + 1
