import {Routes,ApplicationCommandOptionType as Option} from 'discord.js'
position = {type:Option.String,name:'position',description:'Where to add it',choices:[{name:'End of queue',value:'end'},{name:'Play next',value:'next'}]}
defs = [
  ['play', 'Play a track, album, artist or playlist', 'Song, album, artist or link · e.g. Ninajirachi iPod Touch'],
  ['album', 'Play an album in order', 'Album name or link · e.g. underscores Wallsocket'],
  ['artist', 'Play up to ten top songs', 'Artist name or link · e.g. Kraftwerk'],
  ['playlist', 'Play a public playlist', 'Playlist name or a Spotify, Apple Music, YouTube or SoundCloud link'],
  ['skip', 'Skip the current song'], ['stop', 'Stop playback and clear the queue'],
  ['join', 'Bring the player to your voice channel'], ['pause', 'Pause playback'],
  ['resume', 'Resume playback'], ['queue', 'Show the queue'],
  ['shuffle', 'Shuffle the upcoming songs'], ['clear', 'Remove all upcoming songs'],
  ['nowplaying', 'Show the current track and player'], ['history', 'Browse the last 20 tracks and add one again'],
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
  # Retire only former K7 slash commands, never matching context menus.
  retired = (c) -> c.name in ['diagnostic','ytm','ytm-library'] and (c.type ? 1) is 1 and not desired.some((d) -> d.name is c.name and (d.type ? 1) is 1)
  obsolete = old.filter retired
  return changes.length unless obsolete.length
  await app.commands.delete c.id for c in obsolete
  remaining = await app.client.rest.get route
  throw Error('Retired command still registered.') if remaining.some retired
  changes.length + obsolete.length

choices = (items) -> {name,value} for name,value of items
modes =
  'Song or video':'track'
  'Album':'album'
  'Artist · top songs':'artist'
  'Playlist or mix':'playlist'
  'Song radio':'radio'
  'Artist · albums, singles and EPs':'releases'
  'Podcast':'podcast'
  'Library · songs':'library_track'
  'Library · albums':'library_album'
  'Library · artists':'library_artist'
  'Library · playlists':'library_playlist'
  'Library · podcasts':'library_podcast'
  'Uploaded songs':'uploads'
  'Recommendations':'home'
field = (name,description,extra={}) -> {name,description,type:Option.String,...extra}
# Optional browsing and personal actions live on the existing player.
# Plain requests always use the full recording resolver.
commands.get('play').options.push(
  field 'type','Browse a specific kind of result',choices:choices(modes)
  field 'item','Pick one song, release, episode or recommendation',autocomplete:true,max_length:200
  field 'profile','Your configured YouTube Music profile name',max_length:32
  field 'action','Edit your library instead of playing the selection',choices:choices({'Add':'add','Remove':'remove','Like':'like','Dislike':'dislike'})
)
