import {Routes,ApplicationCommandOptionType as Option} from 'discord.js'
position = {type:Option.String,name:'position',description:'Where to add it',choices:[{name:'End of queue',value:'end'},{name:'Play next',value:'next'}]}
defs = [
  ['play', 'Play a track, album, artist or playlist', 'Song, album, artist or link · e.g. Ninajirachi iPod Touch'],
  ['album', 'Play an album in order', 'Album name or link · e.g. underscores Wallsocket'],
  ['artist', 'Play up to ten top songs', 'Artist name or link · e.g. Kraftwerk'],
  ['playlist', 'Play a public playlist', 'Spotify, Apple Music, YouTube or SoundCloud playlist link'],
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
  # Retire only K7's old slash command. Leave context menus and other commands alone.
  retired = (c) -> c.name is 'diagnostic' and (c.type ? 1) is 1
  return changes.length if desired.some(retired) or not old.some(retired)
  await app.commands.delete c.id for c in old when retired c
  remaining = await app.client.rest.get route
  throw Error('Retired command still registered.') if remaining.some retired
  changes.length + 1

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
profile = field 'profile','Your configured YouTube Music profile name',max_length:32
query = field 'query','Search, paste a YouTube link or pick a suggestion',autocomplete:true,max_length:2048
register = (name,description,options) -> commands.set name,{name,description,type:1,contexts:[0],integration_types:[0],options}
register 'ytm','Play from YouTube Music',[
  field 'type','What to look for',required:true,choices:choices(modes)
  query
  field 'item','Pick one song, release, episode or recommendation',autocomplete:true,max_length:200
  position
  profile
]
register 'ytm-library','Update your own YouTube Music library',[
  field 'action','Change to make',required:true,choices:choices({'Add':'add','Remove':'remove','Like':'like','Dislike':'dislike'})
  field 'type','Defaults to song',choices:choices({'Song':'track','Album':'album','Artist':'artist','Playlist':'playlist'})
  {...query,description:'Select a suggestion or leave empty for the current song'}
  profile
]
