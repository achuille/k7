import {albumDetails} from './albums.js'
import { provider } from './provider.js'
import { editLibrary, lookupYtm, searchYtm, suggestYtm, youtubeRequest, lookupLink, ytmTrack } from './ytm.js'
import { prepareDecoder, stopStandby } from './audio.js'
import { ChannelType, Client, Events, GatewayIntentBits, Options, PermissionFlagsBits } from 'discord.js'
import { joinVoiceChannel } from '@discordjs/voice'
import { songMatches } from './catalog-search.js'
import { within } from './metadata.js'
import { PublicAudio } from './external.js'
import { findCatalogTrack, buildCatalog, identifyExternalLink, collectionRequest, resolveCollection, catalogSong, pageTitle } from './collections.js'
import { MusicSession } from './session.js'
import { commands, syncCommands } from './commands.js'
import { trackLabel, skipMessage, link, queueKey } from './views.js'
import { VoiceStatus } from './status.js'
import { addModal, VoicePanel } from './panel.js'
import { parsePlayRequest, inRequestOrder } from './requests.js'
import { autocomplete, exactChoice, remember, lastSearch, selectedSong, suggestedAlbum, suggestedSong } from './suggestions.js'

code = (err) -> err?.code ? err?.name
{DISCORD_TOKEN,MUSIC_CATALOG_FILE} = process.env
delete process.env[key] for key in ['DISCORD_TOKEN','SOUNDCLOUD_CLIENT_ID','SOUNDCLOUD_CLIENT_SECRET']
throw Error 'Missing DISCORD_TOKEN.' unless token = DISCORD_TOKEN?.trim()
catalog = buildCatalog MUSIC_CATALOG_FILE
audio = new PublicAudio(undefined,provider)
export sessions = new Map()
export client = new Client
  intents:[GatewayIntentBits.Guilds,GatewayIntentBits.GuildVoiceStates]
  allowedMentions:{parse:[],repliedUser:false}
  makeCache:Options.cacheWithLimits MessageManager:0,UserManager:{maxSize:128,keepOverLimit:(u) -> u.id is u.client.user?.id}
  sweepers:{
    ...Options.DefaultSweeperSettings
    guildMembers:{interval:600,filter:-> (m) -> m.id isnt m.client.user?.id and not m.guild.voiceStates.cache.has(m.id)}
  }
voiceOf = (i) -> i.guild?.voiceStates.cache.get i.user.id
warmProvider = ->
  return unless process.env.K7_YTM_WARM and not provider.child
  provider.call({op:'ready'}).then (version) -> console.log 'YouTube Music ready',version
  .catch -> console.warn 'YouTube Music unavailable'
url = (s) -> /^https?:/i.test s
wrongChannel = 'Join K7’s voice channel.'
joinFirst = 'Join a voice channel first.'
expired = 'Player expired. Use /play.'
missingVoicePermission = 'K7 needs permission to join and speak.'
queueFull = 'Queue full. Remove a few tracks in Queue and try again.'
requestExpired = 'Playback stopped. Use /play to start again.'
friendlyError = (err,kind) ->
  return 'Request cancelled.' if err?.name is 'AbortError'
  return 'Search is taking too long. Try again in a moment.' if err?.name is 'TimeoutError'
  switch err?.message
    when 'Check your YouTube Music profile.', 'No YouTube Music results.', 'Select a fresh YouTube Music suggestion.', 'Invalid YouTube trim.'
      err.message
    when wrongChannel,missingVoicePermission,queueFull,requestExpired,'Paste a public playlist link.','Enter a song or artist (up to 200 characters).'
      err.message
    when 'Collection exceeds the 200-track limit.' then 'Choose a playlist or album with up to 200 tracks.'
    when 'No matching official recording.','Track unavailable.' then 'Couldn’t find that song. Try the title and artist or paste a link.'
    when 'Album not found.' then 'Couldn’t find that album. Try the album name and artist or paste its link.'
    when 'Artist not found.' then 'Couldn’t find that artist. Check the name or paste a link.'
    when 'No public tracks found.','Collection unavailable.' then 'Couldn’t open that collection. Try another public link.'
    when 'Invalid Music Assistant link.' then 'Paste a Music Assistant track or playlist link.'
    when 'Use a supported album or playlist link.','Use a link to one YouTube video.','Enter an HTTPS track link or a song title.','Use a YouTube, SoundCloud, Bandcamp, Vimeo, Spotify, Deezer or Apple Music track link.'
      'K7 can’t open that link. Try searching by name.'
    else
      if kind is 'join' then 'Couldn’t join that voice channel. Try again in a moment.' else 'Search is unavailable. Try again in a moment.'
makeTrack = (text) ->
  return audio.fromSearch(text) unless url text
  external = identifyExternalLink text
  pinned = findCatalogTrack external,catalog
  audio.fromLink (if pinned then identifyExternalLink(pinned.permalink) else external),pinned or selectedSong(external.url)
directTrack = (item,url) -> audio.fromCatalog {...item,catalogUrl:url,externalUrl:url,direct:{url,duration:item.duration}}
lookup = (q,preferred,requestSignal) ->
  requestSignal.throwIfAborted()
  if request = youtubeRequest(q)
    if request.kind is 'track' and not request.trim
      return {tracks:[makeTrack(q)]} if findCatalogTrack(request.link,catalog)
      if (choice = selectedSong request.link.url)?.artist and choice.title and choice.duration
        return {tracks:[directTrack(choice,request.link.url)]}
    try return await lookupLink request,within(8500,requestSignal),audio
    catch err
      requestSignal.throwIfAborted()
      throw err if request.trim or err.message is 'Collection exceeds the 200-track limit.'
      # Keep the existing public resolver available during a provider outage.
  if match = /^playlist\s+(?!https?:)(.+)$/i.exec q
    return searchYtm 'playlist',match[1],requestSignal,audio
  if request = collectionRequest(q)
    try collection = await resolveCollection request,requestSignal,preferred
    catch err
      requestSignal.throwIfAborted()
      throw err if preferred or not request.provider.endsWith(' search') or /200-track limit/.test(err.message)
      return searchYtm request.provider.split(' ')[0],request.value,requestSignal,audio
    tracks = for item,index in collection.tracks
      if item.artist and item.catalogUrl then audio.fromCatalog item,(collection if collection.kind is 'album'),index
      else if item.url and item.artist and item.title and item.duration then directTrack item,item.url
      else {...makeTrack(item.url or item.name[...200]),name:item.name,catalogUrl:collection.url,duration:item.duration}
    return {collection,tracks}
  signal = within 6500,requestSignal
  if url q
    track = makeTrack q
  else
    try track = await audio.pick(q,signal)
    catch err
      requestSignal.throwIfAborted()
      throw err unless err.message is 'No matching official recording.' or err.code is 'K7_SEARCH' or signal.aborted
      [hit] = await songMatches(q,within(2000,requestSignal),true).catch(-> [])
      unless hit
        return searchYtm 'track',q,requestSignal,audio
      track = makeTrack hit.url
  if track.external?.id
    song = await catalogSong(track.external,within(4500,requestSignal)) or throw Error 'Track unavailable.'
    track = audio.fromCatalog song
  {tracks:[track]}
connect = ({guild,channel:output},channel) ->
  if (s = sessions.get guild.id) and not s.closed
    if s.channelId is channel.id
      s.panel.follow output
      s.audienceChanged() if s.emptyRoom
      return s
    throw Error(wrongChannel) if s.current or s.queue.length or s.pendingMusic or s.hasAudience()
    s.close()
  throw Error(missingVoicePermission) unless channel.joinable and channel.speakable
  voice = joinVoiceChannel guildId:guild.id,channelId:channel.id,adapterCreator:guild.voiceAdapterCreator,selfDeaf:true
  remove = ->
    sessions.delete guild.id if sessions.get(guild.id) is s
    unless sessions.size
      stopStandby()
      provider.updateIdle false
  s = new MusicSession voice,channel.id,remove, -> [s.panel,s.voiceStatus].forEach (widget) -> widget.update()
  s.panel = new VoicePanel output,s
  s.voiceStatus = new VoiceStatus channel,s
  s.hasAudience = -> guild.voiceStates.cache.some (state) -> state.channelId is channel.id and state.id isnt client.user.id and not state.member?.user.bot
  sessions.set guild.id,s
  provider.updateIdle true if sessions.size is 1
  s.advance()
  s
reply = (i,text,ack) ->
  return if ack and not await ack
  result = await (if ack then i.editReply(text) else i.reply(text))
  panel.bump() if (panel = sessions.get(i.guildId)?.panel) and i.channelId is panel.channel.id
  result
browse = (i) -> i.commandName is 'play' and ['type','item','profile','action'].some (k) -> i.options.getString?(k)
play = (i,modalNext,albumInput=false) ->
  {guild,user,commandName:cmd,options} = i
  ytm = not modalNext? and browse(i)
  ack = i.deferReply().then (-> true),(-> false)
  try
    unless ytm
      text = if modalNext? then i.fields.getTextInputValue('query') else options.getString(if cmd is 'playlist' then 'link' else 'query')
      return reply(i,'Enter a song, album, artist or link.',ack) unless text?.trim()
      req = parsePlayRequest text,not modalNext?
    voice = voiceOf(i)
    voice = await guild.voiceStates.fetch(user.id,force:true).catch(->) unless voice?.channel
    return reply(i,joinFirst,ack) unless voice?.channel?.type is ChannelType.GuildVoice
    unless ytm
      q = if modalNext? or cmd is 'play' then req.query else "#{cmd} #{req.query}"
    q = "album #{q}" if albumInput and not /^album\s/i.test(q)
    pos = options?.getString('position')
    next = if pos then pos is 'next' else req?.next or modalNext
    s = connect i,voice.channel
    prepareDecoder() unless s.current
    s.panel.show()
    findTracks = (signal) ->
      return lookupYtm(i,signal,audio) if ytm
      preferred = suggestedAlbum i,q
      return lookup(q,preferred,signal) if /^album /i.test(q)
      selected = preferred or suggestedSong(i,q) or await exactChoice(q,signal)
      lookup (selected or q),undefined,signal
    confirmed = (signal) ->
      accepted = ack.then (ok) -> throw Error(requestExpired) unless ok
      [result] = await Promise.all [findTracks(signal),accepted]
      result
    message = await inRequestOrder s,confirmed,({collection,tracks}) ->
      throw Error(requestExpired) if s.closed or voiceOf(i)?.channelId isnt s.channelId
      prefix = s.playLabel(next)+' · '
      t.requestedBy = user.id for t in tracks
      # The live player shows holds and automatic retries. Keep the text channel quiet.
      throw Error(queueFull) unless s.enqueueMany tracks,undefined,next,collection
      [first] = tracks
      if collection
        count = if tracks.length < collection.total then "#{tracks.length} of #{collection.total}" else tracks.length
        name = trackLabel name:collection.name,externalUrl:collection.url
        if collection.kind is 'album'
          detail = albumDetails {year:collection.year,count:collection.total}
          partial = if tracks.length < collection.total then " · #{tracks.length} available" else ''
          return "#{prefix}#{name}  `#{detail}`#{partial}\nFirst · #{trackLabel(first)}"
        return "#{prefix}#{name} · #{count} #{if tracks.length is 1 then 'track' else 'tracks'}\nFirst · #{trackLabel(first)}"
      entry = first.external and [s.current,...s.queue].find((t) -> t?.openSource is first.openSource)
      if entry?.resolving and caption = await pageTitle(first.external).catch(->)
        s.describe entry,{...caption,resolving:false} if entry.resolving
      prefix+trackLabel(entry or first)
    remember guild.id,q unless ytm
    reply i,message,ack
  catch err then reply i,friendlyError(err,cmd),ack
controls =
  shuffle: (s) -> if s.shuffle() then "Shuffled #{s.queue.length} tracks." else 'Add at least two tracks.'
  clear: (s) -> if s.clearQueue() then 'Queue cleared.' else 'Queue empty.'
  pause: (s) -> if s.player.pause() then 'Paused' else 'Nothing to pause.'
  resume: (s) ->
    next = s.queue[0]
    return "Resuming · #{trackLabel(next)}" if s.resumeBatch(next?.id)
    if s.player.unpause() then 'Resumed' else 'Nothing paused.'
  skip: (s) ->
    msg = s.current and skipMessage(s.current,(s.queue[0] unless s.queue[0]?.batch?.held))
    if msg and s.skip() then msg else 'Nothing to skip.'
export handleCommand = (i) ->
  {guild,commandName:cmd} = i
  s = sessions.get i.guildId
  channel = voiceOf(i)?.channel
  unless panelAction = i.customId?.startsWith('k7:') and (i.isMessageComponent() or i.isModalSubmit())
    return unless command = commands.get(action = cmd)
    if channel?.type is ChannelType.GuildVoice and (not s or s.channelId is channel.id)
      warmProvider() if command.options.length or cmd is 'join'
    if i.isAutocomplete()
      if browse(i) or cmd is 'play' and i.options.getFocused(true)?.name is 'item'
        return i.respond await suggestYtm(i).catch(-> [])
      try {query,next} = parsePlayRequest i.options.getFocused(),true
      catch then return i.respond([])
      warm = cmd is 'play' and query.length>=3 and channel and not s?.current
      return autocomplete i,(if cmd is 'play' then query else "#{cmd} #{query}"),next,(audio.youtube if warm)
    return unless i.isChatInputCommand()
    return reply(i,'Server unavailable.') unless guild?.available
    if cmd is 'play' and i.options.getString('action')
      await i.deferReply flags:64
      current = s?.current if channel and s?.channelId is channel.id
      try message = await editLibrary i,current
      catch err then message = friendlyError(err,cmd)
      return i.editReply message
    return play(i) if command.options.length
    return reply(i,joinFirst) unless channel?.type is ChannelType.GuildVoice
    return reply(i,wrongChannel) if s and s.channelId isnt channel.id
    if cmd is 'join'
      try connect(i,channel).panel.show()
      catch err then return reply i,friendlyError(err,cmd)
      return reply i,"Joined #{channel}."
    return reply(i,'Nothing playing.') unless s
  else
    [,instance,action,param,target,extra] = i.customId.split ':'
    return i.reply(expired) unless s and s.panel.instance is instance
    return i.reply(wrongChannel) unless channel?.id is s.channelId
    if i.isModalSubmit()
      return if action is 'submit' and param in ['next','add','album'] then play(i,param is 'next',param is 'album') else i.reply(expired)
  {panel,current,queue} = s
  if panelAction
    return i.deferUpdate() if i.message?.id and panel.message?.id and i.message.id isnt panel.message.id
    return i.showModal(addModal(panel,action is 'next',lastSearch(i.guildId),action is 'album')) if action in ['add','next','album']
    return i.deferUpdate() if action in ['skip','pause','resume'] and param isnt current?.id
    next = queue[0] unless queue[0]?.batch?.held
    if action is 'skip' and target isnt (next?.id or 'end')
      panel.update true
      return i.reply if next then "Queue changed · Next up · #{trackLabel(next)}" else 'Queue changed · No next track.'
    return i.deferUpdate() if action in ['promote','remove','replay'] and (not target or target isnt panel.selection)
  else panel.follow i.channel
  switch action
    when 'stop'
      s.close()
      return reply(i,'Stopped playback.') unless panelAction
    when 'continue'
      panel.show() if s.resumeBatch param
    when 'view' then panel.show param,Number(target) or 0,(if extra is 'select' then i.values[0] else extra)
    when 'queue','history','nowplaying'
      panel.show if cmd is 'nowplaying' then 'player' else cmd
      panel.bump true
      await i.deferReply()
      return i.deleteReply().catch(->)
    when 'status'
      return reply(i,'You need permission to set the voice status.') unless channel.permissionsFor(i.user.id)?.has(PermissionFlagsBits.SetVoiceChannelStatus)
      await i.deferReply()
      return i.editReply await s.voiceStatus.toggle()
    when 'promote','remove'
      entry = s.remove target,action is 'promote'
      verb = if action is 'remove' then 'Removed' else 'Up next'
      panel.show 'queue',Number(param),null,(if entry then "#{verb} · #{trackLabel(entry)}" else 'That track has left the queue.')
    when 'replay'
      entry = s.history.find (t) -> t.id is target
      return i.reply('Track expired.') unless entry
      label = s.playLabel()
      if entry.ytm
        {ctx,item} = entry.ytm
        return i.reply('Only the requester can replay this profile item.') if ctx.profile and ctx.owner isnt i.user.id
        replay = ytmTrack ctx,item,audio
      else if entry.catalogUrl and entry.sourcePage and entry.artist and entry.title and entry.duration
        replay = directTrack entry,entry.sourcePage
      else replay = makeTrack(link(entry) or entry.name)
      ok = s.enqueue {...replay,release:entry.release,name:entry.name,requestedBy:i.user.id}
      panel.show 'player',0,null,(if ok then "#{label} · #{trackLabel(entry)}" else 'Queue full.')
    when 'pause','resume','skip','clear','shuffle'
      if panelAction and action is 'clear'
        return i.deferUpdate() unless panel.selection is 'confirm'
        if target isnt queueKey(queue)
          panel.show 'queue',Number(param),null,'Queue changed. Check it before clearing.'
          return i.deferUpdate()
      notice = controls[action] s
      panel.show (if panelAction and action in ['shuffle','clear'] then 'queue' else 'player'),0,null,(notice if panelAction and action not in ['pause','resume'])
      return reply(i,notice) unless panelAction
    else return i.reply expired
  i.deferUpdate()
client.on Events.InteractionCreate,(i) -> handleCommand(i).catch (err) ->
  return i.respond([]).catch(->) if i.isAutocomplete() and not i.responded and err.code isnt 10062
  console.error 'Command failed.',code(err)
  return if i.isAutocomplete() or i.replied
  i[if i.deferred then 'editReply' else 'reply']('Command failed. Try again.').catch(->)
client.on Events.VoiceStateUpdate,(before,after) ->
  {guild,id} = after
  if not after.channelId and guild.voiceStates?.cache.get(id) is after
    guild.voiceStates.cache.delete id
    guild.members.cache.delete id unless id is client.user.id
  return unless before.channelId isnt after.channelId and s = sessions.get guild.id
  return unless s.channelId in [before.channelId,after.channelId]
  return s.close() if after.id is client.user.id and before.channelId is s.channelId
  s.audienceChanged()
client.on Events.Raw,({t,d}) ->
  s.voiceStatus.observe d.status if t is 'VOICE_CHANNEL_STATUS_UPDATE' and (s = sessions.get(d.guild_id))?.channelId is d.id
client.on Events.GuildDelete,(guild) -> sessions.get(guild.id)?.close()
client.on Events.Error,(err) -> console.error 'Discord error.',code(err)
lifetime = new AbortController()
export shutdownSignal = lifetime.signal
startup = setTimeout (-> process.exit 1),60000
client.once Events.ClientReady,(ready) ->
  return if shutdownSignal.aborted
  clearTimeout startup
  console.log 'K7 online',ready.guilds.cache.size,'servers'
  console.log 'Invite:',ready.generateInvite(scopes:['bot','applications.commands'],permissions:PermissionFlagsBits.Administrator) unless ready.guilds.cache.size
  sync = -> syncCommands(ready.application).then ((n) -> console.log 'K7 commands updated',n),(err) ->
    console.warn 'Command sync failed',code(err)
    startup = setTimeout(sync,60000).unref() unless shutdownSignal.aborted
  sync()
  if ready.application.emojis
    ready.application.emojis.fetch().then ((items) -> console.log 'K7 icons',items.filter((item) -> item.name.startsWith('k7_')).size),
      (err) -> console.warn 'Using standard controls',code(err)
  warmProvider()
shutdown = ->
  return if shutdownSignal.aborted
  lifetime.abort()
  clearTimeout startup
  s.close() for s from sessions.values()
  stopStandby()
  provider.close()
  audio.youtube.close()
  audio.memory.save()
  client.destroy()
process.once signal,shutdown for signal in ['SIGINT','SIGTERM']
client.login(token).catch (err) ->
  return if shutdownSignal.aborted
  console.error 'Discord login failed.',code(err)
  process.exit 1
