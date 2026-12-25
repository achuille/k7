import {Routes,ApplicationCommandOptionType as Option} from 'discord.js'
position = {type:Option.String,name:'position',description:'Where to add it',choices:[{name:'End of queue',value:'end'},{name:'Play next',value:'next'}]}
defs = [
  ['play', 'Play a track, album, artist or playlist', 'Song, artist or link · e.g. Ninajirachi iPod Touch'],
  ['album', 'Play an album in order', 'Album name or link · e.g. underscores Wallsocket'],
  ['artist', 'Play up to ten top songs', 'Artist name or link · e.g. Kraftwerk'],
  ['playlist', 'Play a public playlist', 'Spotify, Apple Music, YouTube or SoundCloud playlist link'],
  ['skip', 'Skip the current song'], ['stop', 'Stop playback and clear the queue'],
  ['join', 'Bring the player to your voice channel'], ['pause', 'Pause playback'],
  ['resume', 'Resume playback'], ['queue', 'Show the queue'],
  ['shuffle', 'Shuffle the upcoming songs'], ['clear', 'Remove all upcoming songs'],
  ['nowplaying', 'Show the current track and player'], ['history', 'Browse the last 20 tracks and add one again'],
  ['status', 'Toggle the track title in the voice channel status'],
  ['diagnostic', 'Privately check playback, interruptions and retries for this voice session'],
]
export commands = new Map
for [name,description,hint] in defs
  input = if name is 'playlist' then 'link' else 'query'
  query = {name:input,type:Option.String,description:hint,autocomplete:input is 'query',required:true,max_length:2048}
  commands.set name,{name,description,type:1,contexts:[0],integration_types:[0],options:(if hint then [query,position] else [])}
commands.get('diagnostic').options.push {name:'albums',type:Option.Boolean,description:'Include a private track report for your album requests in this session'}
signature = (c) ->
  options = for o in c.options or []
    [o.name,o.description,o.type,!!o.required,!!o.autocomplete,o.max_length,o.min_length,o.choices?.map((v) -> [v.name,v.value])]
  JSON.stringify [c.name,c.description,c.type ? 1,c.contexts,c.integration_types ? [0],!!c.nsfw,options]
export syncCommands = (app,specs=commands.values()) ->
  old = await app.client.rest.get Routes.applicationCommands(app.id)
  current = new Set old.map(signature)
  changes = Array.from(specs,(s) -> s.toJSON?() ? s).filter (data) -> not current.has signature(data)
  await app.commands.create {...data,integration_types:data.integration_types ? [0]} for data in changes
  changes.length
