import { prepareDecoder } from './audio.js'
import { ChannelType, Events, MessageFlags, PermissionFlagsBits } from 'discord.js'
import { joinVoiceChannel } from '@discordjs/voice'
import { songMatches } from './catalog-search.js'
import { PublicAudio } from './external.js'
import { findCatalogTrack, buildCatalog, identifyExternalLink, collectionRequest, resolveCollection, catalogSong, pageTitle } from './collections.js'
import { MusicSession } from './session.js'
import { commands } from './commands.js'
import { trackLabel, skipMessage } from './views.js'
import { openQueue, browseQueue, consumeQueueAdd } from './queue.js'
import { VoiceStatus } from './status.js'
import { addModal, VoicePanel } from './panel.js'
import { parsePlayRequest, inRequestOrder } from './requests.js'
import { autocomplete, exactChoice, remember, lastSearch, selectedSong, suggestedAlbum, suggestedSong } from './suggestions.js'

code = (err) -> err?.code ? err?.name

# Bind the player to a client without starting a gateway connection.
export attachPlayer = (client,catalogFile,joinVoice = joinVoiceChannel) ->
  catalog = buildCatalog catalogFile
  audio = new PublicAudio()
  sessions = new Map()
  # A guild can get a replacement session before Discord acknowledges /stop.
  departures = new Map()
  voiceOf = (i) -> i.guild?.voiceStates.cache.get i.user.id
  url = (s) -> /^https?:/i.test s
  wrongChannel = 'Join K7’s voice channel.'
  joinFirst = 'Join a voice channel first.'
  expired = 'Player expired. Use /play.'
  disconnected = 'Voice disconnected. Use /resume to reconnect.'
  missingStatusPermission = 'You need permission to set the voice status.'
  missingVoicePermission = 'K7 needs permission to join and speak.'
  queueFull = 'Queue full. Remove a few tracks in Queue and try again.'
  requestExpired = 'Playback stopped. Use /play to start again.'
  friendlyError = (err,kind) ->
    return 'Search is taking too long. Try again in a moment.' if err?.name in ['AbortError','TimeoutError']
    switch err?.message
      when wrongChannel,missingVoicePermission,queueFull,requestExpired,'Paste a public playlist link.','Enter a song or artist (up to 200 characters).'
        err.message
      when 'Collection exceeds the 200-track limit.' then 'Choose a playlist or album with up to 200 tracks.'
      when 'No matching official recording.','Track unavailable.' then 'Couldn’t find that song. Try the title and artist or paste a link.'
      when 'Album not found.' then 'Couldn’t find that album. Try the album name and artist or paste its link.'
      when 'Artist not found.' then 'Couldn’t find that artist. Check the name or paste a link.'
      when 'No public tracks found.','Collection unavailable.' then 'Couldn’t open that collection. Try another public link.'
      when 'Use a supported album or playlist link.','Use a link to one YouTube video.','Enter an HTTPS track link or a song title.','Use a YouTube, SoundCloud, Bandcamp, Vimeo, Spotify, Deezer or Apple Music track link.'
        'K7 can’t open that link. Try searching by name.'
      else
        if kind is 'join' then 'Couldn’t join that voice channel. Try again in a moment.' else 'Search is unavailable. Try again in a moment.'
  makeTrack = (text) ->
    return audio.fromSearch(text) unless url text
    external = identifyExternalLink text
    pinned = findCatalogTrack external,catalog
    audio.fromLink (if pinned then identifyExternalLink(pinned.permalink) else external),pinned or selectedSong(external.url)
  lookup = (q,preferred) ->
    if request = collectionRequest(q)
      collection = await resolveCollection request,undefined,preferred
      tracks = for item,index in collection.tracks
        if item.artist and item.catalogUrl then audio.fromCatalog item,(collection if collection.kind is 'album'),index
        else {...makeTrack(item.url or item.name[...200]),name:item.name,catalogUrl:collection.url,duration:item.duration}
      return {collection,tracks}
    signal = AbortSignal.timeout 6500
    if url q
      track = makeTrack q
    else
      try track = await audio.pick(q,signal)
      catch err
        throw err unless err.message is 'No matching official recording.'
        [hit] = await songMatches q,signal,true
        throw err unless hit
        track = makeTrack hit.url
    if track.external?.id
      song = await catalogSong(track.external,signal) or throw Error 'Track unavailable.'
      track = audio.fromCatalog song
    {tracks:[track]}
  canJoin = (channel) -> channel.joinable and channel.speakable
  openVoice = (guild,channel) ->
    throw Error(missingVoicePermission) unless canJoin channel
    joinVoice guildId:guild.id,channelId:channel.id,adapterCreator:guild.voiceAdapterCreator,selfDeaf:true
  connect = ({guild,channel:output},channel) ->
    if (s = sessions.get guild.id) and not s.closed
      return s if s.channelId is channel.id
      throw Error(wrongChannel) if s.current or s.queue.length or s.requestTail or s.hasAudience()
      throw Error(missingVoicePermission) unless canJoin channel
      s.close()
    voice = openVoice guild,channel
    remove = ->
      return unless sessions.get(guild.id) is s
      sessions.delete guild.id
      departures.set guild.id,s.departures if s.departures.size
    update = -> [s.panel,s.voiceStatus].forEach (widget) -> widget.update()
    s = new MusicSession voice,channel.id,remove,update,departures.get(guild.id)
    departures.delete guild.id
    s.panel = new VoicePanel output,s
    s.voiceStatus = new VoiceStatus channel,s
    s.hasAudience = -> guild.voiceStates.cache.some (state) -> state.channelId is channel.id and state.id isnt client.user.id and not state.member?.user.bot
    sessions.set guild.id,s
    s.advance()
    s
  reply = (i,text,ack) ->
    return if ack and not await ack
    result = await (if ack then i.editReply(text) else i.reply(text))
    panel.bump() if (panel = sessions.get(i.guildId)?.panel) and i.channelId is panel.channel.id
    result
  # Every modal belongs to its originating session. Only slash commands can
  # create a new player or move one after a successful request.
  play = (i,modal,sourceSession) ->
    {guild,user,commandName:cmd,options} = i
    privateAdd = modal is 'queue'
    ack = i.deferReply(if privateAdd then {flags:MessageFlags.Ephemeral} else undefined).then (-> true),(-> false)
    respond = (content) ->
      return reply(i,content,ack) unless privateAdd
      i.editReply {content,allowedMentions:{parse:[]}} if await ack
    try
      text = if modal then i.fields.getTextInputValue('query') else options.getString(if cmd is 'playlist' then 'link' else 'query')
      return respond('Enter a song, album, artist or link.') unless text?.trim()
      req = parsePlayRequest text,not modal
      voice = voiceOf(i)
      voice = await guild.voiceStates.fetch(user.id,force:true).catch(->) unless voice?.channel or sourceSession
      return respond(joinFirst) unless voice?.channel?.type is ChannelType.GuildVoice
      q = if modal or cmd is 'play' then req.query else "#{cmd} #{req.query}"
      q = "album #{q}" if modal is 'album' and not /^album\s/i.test(q)
      pos = options?.getString('position')
      next = if pos then pos is 'next' else req.next or modal is 'next'
      s = sourceSession or connect i,voice.channel
      validate = ->
        throw Error(requestExpired) if s.closed or sessions.get(i.guildId) isnt s
        throw Error(wrongChannel) if voiceOf(i)?.channelId isnt s.channelId
      validate() if sourceSession
      unless privateAdd
        prepareDecoder() unless s.current or s.resumeUntil
        s.panel.show()
      findTracks = ->
        throw Error(requestExpired) unless await ack
        validate()
        preferred = suggestedAlbum i,q
        return lookup(q,preferred) if /^album /i.test(q)
        selected = preferred or suggestedSong(i,q) or await exactChoice(q)
        lookup selected or q
      commit = ({collection,tracks}) ->
        validate()
        prefix = s.playLabel(next)+' · '
        t.requestedBy = user.id for t in tracks
        # The live player shows holds and automatic retries. Keep the text channel quiet.
        throw Error(queueFull) unless s.enqueueMany tracks,undefined,next,collection
        s.panel.follow i.channel unless sourceSession
        [first] = tracks
        if collection
          count = if tracks.length < collection.total then "#{tracks.length} of #{collection.total}" else tracks.length
          name = trackLabel name:collection.name,externalUrl:collection.url
          return "#{prefix}#{name} · #{count} #{if tracks.length is 1 then 'track' else 'tracks'}\nFirst · #{trackLabel(first)}"
        entry = first.external and [s.current,...s.queue].find((t) -> t?.openSource is first.openSource)
        if entry?.resolving and caption = await pageTitle(first.external).catch(->)
          entry.describe({...caption,resolving:false}) if entry.resolving and not s.closed
        prefix+trackLabel(entry or first)
      message = await inRequestOrder s,findTracks,commit,privateAdd
      message += '\nUse /resume to reconnect.' if s.resumeUntil and not s.reconnecting
      remember guild.id,q unless privateAdd or url q
      respond message
    catch err then respond friendlyError(err,cmd)
  whisper = (i,content) -> i.reply {content,flags:MessageFlags.Ephemeral,allowedMentions:{parse:[]}}
  unavailable = {shuffle:'Add at least two upcoming tracks.',pause:'Nothing to pause.',resume:'Nothing paused.',skip:'Nothing to skip.'}
  controls =
    shuffle: (s) -> "Shuffled #{count} tracks." if count = s.shuffle()
    pause: (s) -> 'Paused' if s.player.pause()
    resume: (s) ->
      next = s.queue[0]
      return "Resuming · #{trackLabel(next)}" if s.resumeBatch(next?.id)
      'Resumed' if s.player.unpause()
    skip: (s) ->
      if s.current
        msg = if s.queue[0]?.batch?.held then "Skipped #{trackLabel(s.current)} · #{s.queue.length} on hold" else skipMessage(s.current,s.queue[0])
      msg if msg and s.skip()
  handleCommand = (i) ->
    {guild,commandName:cmd} = i
    s = sessions.get i.guildId
    channel = voiceOf(i)?.channel
    unless panelAction = i.customId?.startsWith('k7:') and (i.isMessageComponent() or i.isModalSubmit())
      return unless command = commands.get(action = cmd)
      if i.isAutocomplete()
        {query,next} = parsePlayRequest i.options.getFocused(),true
        warm = cmd is 'play' and query.length>=3 and channel and not s?.current and not s?.resumeUntil
        prepareDecoder() if warm
        return autocomplete i,(if cmd is 'play' then query else "#{cmd} #{query}"),next,(audio.youtube if warm)
      return unless i.isChatInputCommand()
      refuse = if cmd in ['queue','history','clear','status'] then whisper else reply
      return refuse(i,'Server unavailable.') unless guild?.available
      return play(i) if command.options.length
      return refuse(i,joinFirst) unless channel?.type is ChannelType.GuildVoice
      return refuse(i,wrongChannel) if s and s.channelId isnt channel.id
      if cmd is 'join' and not s?.resumeUntil
        return whisper(i,missingVoicePermission) unless canJoin channel
        try s = connect i,channel
        catch err then return reply i,friendlyError(err,cmd)
        s.panel.follow i.channel
        s.panel.show()
        return reply i,"Joined #{channel}."
      return refuse(i,'Nothing playing.') unless s
    else
      [,instance,action,param,target,token] = i.customId.split ':'
      queueAdd = action is 'submit' and param is 'queue'
      reject = (text) -> if queueAdd or action in ['view','list'] then whisper(i,text) else i.reply(text)
      return reject(expired) unless s and not s.closed and s.panel.instance is instance
      return reject(expired) if queueAdd and not (i.isModalSubmit() and consumeQueueAdd(i,s,target,token))
      return reject(wrongChannel) unless channel?.id is s.channelId
      if i.isModalSubmit()
        return play(i,param,s) if queueAdd
        return reject(expired) if i.message?.id and s.panel.message?.id and i.message.id isnt s.panel.message.id
        return reject(expired) if i.channelId and i.channelId isnt s.panel.channel.id
        return if action is 'submit' and param in ['next','add','album'] then play(i,param,s) else i.reply(expired)
    {panel,current,queue,player} = s
    refusal = ->
      return expired if s.closed or sessions.get(i.guildId) isnt s
      return wrongChannel unless voiceOf(i)?.channelId is s.channelId
    if panelAction
      if action is 'list'
        return browseQueue i,s,makeTrack, -> not refusal()
      return i.deferUpdate() if i.message?.id and panel.message?.id and i.message.id isnt panel.message.id
      return i.showModal(addModal(panel,action is 'next',lastSearch(i.guildId),action is 'album')) if action in ['add','next','album']
      return i.deferUpdate() if action in ['skip','pause','resume'] and param isnt current?.id
      return i.deferUpdate() if action in ['pause','resume'] and s.connection?.state and s.connection.state.status isnt 'ready'
      return i.deferUpdate() if action is 'pause' and player.state.status isnt 'playing'
      return i.deferUpdate() if action is 'resume' and player.state.status isnt 'paused'
      return i.deferUpdate() if action is 'reconnect' and (not s.resumeUntil or s.reconnecting)
      return i.deferUpdate() if s.resumeUntil and action in ['pause','resume','skip','continue']
      if action in ['stop','reconnect'] and param isnt String(s.queueRevision ? 0)
        panel.update true
        return whisper i,'Queue changed. Check the player and try again.'
      next = queue[0] unless queue[0]?.batch?.held
      if action is 'skip' and target isnt (next?.id or 'end')
        panel.update true
        return whisper i,if next then "Queue changed · Next up · #{trackLabel(next)}" else 'Queue changed · No next track.'
      return openQueue(i,s,param) if action is 'view' and param in ['queue','held','history']
    else
      return openQueue(i,s,cmd) if cmd in ['queue','history']
      return openQueue(i,s,'queue','confirm') if cmd is 'clear'
    if s.resumeUntil and action in ['resume','reconnect','join']
      return whisper(i,'Already reconnecting.') if s.reconnecting
      try
        unless s.reconnect(-> openVoice guild,channel)
          return whisper i,if s.closed then expired else friendlyError(null,'join')
        s.voiceStatus.watch()
      catch err then return whisper i,friendlyError(err,'join')
      panel.follow i.channel unless panelAction
      panel.show()
      return if panelAction then i.deferUpdate() else reply(i,'Reconnecting to voice.')
    if s.resumeUntil and action in ['skip','pause','status']
      return whisper i,disconnected
    switch action
      when 'stop'
        s.close()
        return reply(i,'Stopped playback.') unless panelAction
      when 'continue'
        panel.show() if s.resumeBatch param
      when 'nowplaying'
        await i.deferReply flags:MessageFlags.Ephemeral
        return i.editReply reason if reason = refusal()
        panel.follow i.channel
        panel.show()
        panel.bump true
        return i.deleteReply().catch(->)
      when 'status'
        permitted = -> voiceOf(i)?.channel?.permissionsFor?(i.user.id)?.has(PermissionFlagsBits.SetVoiceChannelStatus)
        return whisper(i,missingStatusPermission) unless permitted()
        await i.deferReply flags:MessageFlags.Ephemeral
        return i.editReply reason if reason = refusal()
        return i.editReply disconnected if s.resumeUntil
        return i.editReply missingStatusPermission unless permitted()
        try result = await s.voiceStatus.toggle()
        catch err
          result = if err.status is 403 or err.code in [50001,50013] then 'K7 needs permission to set the voice status.' else 'Couldn’t update the voice status. Try again.'
        return i.editReply result
      when 'pause','resume','skip','shuffle'
        notice = controls[action] s
        return (if panelAction then i.deferUpdate() else reply(i,unavailable[action])) unless notice
        panel.follow i.channel unless panelAction
        if panelAction and action is 'skip' then panel.show notice,target else panel.show()
        return reply(i,notice) unless panelAction
      else return i.reply expired
    i.deferUpdate()
  client.on Events.InteractionCreate,(i) -> handleCommand(i).catch (err) ->
    return if err.code is 10062
    return i.respond([]).catch(->) if i.isAutocomplete() and not i.responded
    console.error 'Command failed.',code(err)
    return if i.isAutocomplete() or i.replied
    # A deferred queue edit may already have a newer write waiting behind it.
    # Never edit that message outside browseQueue's ordering checks.
    message = 'Command failed. Try again.'
    return if i.deferred and i.customId?.split(':')[2] is 'list'
    return whisper(i,message).catch(->) unless i.deferred
    i.editReply(message).catch(->)
  client.on Events.VoiceStateUpdate,(before,after) ->
    return unless s = sessions.get after.guild.id
    return s.voiceStateUpdate(before,after) if after.id is client.user.id
    return if before.channelId is after.channelId
    if s.channelId in [before.channelId,after.channelId]
      s.advance() unless s.current
      s.panel.update() if s.queue.at(-1)?.batch?.held
  client.on Events.Raw,({t,d}) ->
    s.voiceStatus.observe d.status if t is 'VOICE_CHANNEL_STATUS_UPDATE' and (s = sessions.get(d.guild_id))?.channelId is d.id
  client.on Events.GuildDelete,(guild) ->
    sessions.get(guild.id)?.close()
    departures.delete guild.id
  client.on Events.Error,(err) -> console.error 'Discord error.',code(err)
  {sessions,handleCommand,audio}
