import { prepareDecoder } from './audio.js'
import { ChannelType, Events, MessageFlags, PermissionFlagsBits } from 'discord.js'
import { joinVoiceChannel } from '@discordjs/voice'
import { songMatches } from './catalog-search.js'
import { PublicAudio } from './external.js'
import { findCatalogTrack, buildCatalog, identifyExternalLink, collectionRequest, resolveCollection, catalogSong, pageTitle, QUEUE_LIMIT } from './collections.js'
import { MusicSession } from './session.js'
import { commands } from './commands.js'
import { trackLabel, skipMessage } from './views.js'
import { openQueue, browseQueue, claimQueueAdd } from './queue.js'
import { VoiceStatus } from './status.js'
import { addModal, VoicePanel } from './panel.js'
import { parsePlayRequest, inRequestOrder, admitRequests } from './requests.js'
import { autocomplete, exactChoice, remember, lastSearch, selectedSong, suggestedAlbum, suggestedSong } from './suggestions.js'

code = (err) -> err?.code ? err?.name

voiceUnavailable = 'Couldn’t join that voice channel. Try again in a moment.'
# Reusing joinVoiceChannel sends a move without changing the library's
# automatic reconnect target or reporting whether the gateway accepted it.
joinOrMove = (options,connection) ->
  if connection
    throw Error(voiceUnavailable) unless connection.rejoin channelId:options.channelId,selfDeaf:true,selfMute:false
    return connection
  {adapterCreator} = options
  # The adapter processes state packets before the client's voiceStateUpdate.
  # Only the requested channel may configure the transport. The session still
  # sees all arrivals, moves and removals through the client event.
  options.adapterCreator = (api) ->
    adapter = adapterCreator {...api,onVoiceStateUpdate:(data) ->
      api.onVoiceStateUpdate data if data.channel_id is connection?.joinConfig.channelId
    }
    # The shard can disappear between its availability check and the send.
    # Return the adapter's failure signal so the library rolls into recovery.
    destroy: -> adapter.destroy()
    sendPayload: (data) ->
      try adapter.sendPayload data
      catch then false
  connection = joinVoiceChannel options

# Bind the player to a client without starting a gateway connection.
export attachPlayer = (client,catalogFile,joinVoice = joinOrMove) ->
  catalog = buildCatalog catalogFile
  audio = new PublicAudio()
  sessions = new Map()
  starts = new Map()
  sequence = 0
  # A whole session can start and stop during the first acknowledgement or
  # voice lookup. Track only outstanding commands, keyed by stable guild ID.
  opening = new Map()
  cancelStarts = (guild) ->
    starts.delete guild.id
    opening.delete guild.id
  samePlayer = (guild,s,order) ->
    sessions.get(guild.id) is s and (s? or opening.get(guild.id)?.has order)
  # A guild can get a replacement session before Discord acknowledges /stop.
  departures = new Map()
  statusCleanups = new Map()
  statusKey = (guildId,channelId) -> "#{guildId}:#{channelId}"
  voiceOf = (i) -> i.guild?.voiceStates.cache.get i.user.id
  listening = (i,id) ->
    state = voiceOf(i)
    state?.channelId is id and state.channel?.id is id and state.channel.type is ChannelType.GuildVoice
  nextUp = (s) -> s.queue[0] unless s.queue[0]?.batch?.held
  retired = (i,panel) ->
    (i.message?.id and i.message.id isnt panel.message?.id) or (i.channelId and i.channelId isnt panel.channel.id)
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
      when expired,wrongChannel,missingVoicePermission,voiceUnavailable,queueFull,requestExpired,'Paste a public playlist link.','Enter a song or artist (up to 200 characters).'
        err.message
      when 'Collection exceeds the 200-track limit.' then 'Choose a playlist or album with up to 200 tracks.'
      when 'No matching official recording.','Track unavailable.' then 'Couldn’t find that song. Try the title and artist or paste a link.'
      when 'Album not found.' then 'Couldn’t find that album. Try the album name and artist or paste its link.'
      when 'Artist not found.' then 'Couldn’t find that artist. Check the name or paste a link.'
      when 'No public tracks found.','Collection unavailable.' then 'Couldn’t open that collection. Try another public link.'
      when 'Use a supported album or playlist link.','Use a link to one YouTube video.','Enter an HTTPS track link or a song title.','Use a YouTube, SoundCloud, Bandcamp, Vimeo, Spotify, Deezer or Apple Music track link.'
        'K7 can’t open that link. Try searching by name.'
      else
        if kind is 'join' then voiceUnavailable else 'Search is unavailable. Try again in a moment.'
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
  checkMove = (previous,channel) ->
    if previous and (previous.current or previous.queue.length or previous.requestTail or previous.resumeUntil or previous.hasAudience())
      throw Error wrongChannel
    throw Error(missingVoicePermission) unless canJoin channel
  openVoice = (guild,channel,connection) ->
    throw Error(missingVoicePermission) unless canJoin channel
    joinVoice {guildId:guild.id,channelId:channel.id,adapterCreator:guild.voiceAdapterCreator,selfDeaf:true},connection
  connect = ({guild,channel:output},channel) ->
    previous = sessions.get guild.id
    return previous if previous?.channelId is channel.id
    checkMove previous,channel
    pending = starts.get guild.id
    voice = openVoice guild,channel,previous?.connection
    throw Error(voiceUnavailable) if voice.state.status is 'destroyed'
    remove = ->
      return unless sessions.get(guild.id) is s
      sessions.delete guild.id
      cancelStarts guild
      departures.set guild.id,s.departures if s.departures.size
    update = -> [s.panel,s.voiceStatus].forEach (widget) -> widget.update()
    try s = new MusicSession voice,channel.id,remove,update,previous?.departures or departures.get(guild.id)
    catch err
      voice.destroy() unless voice is previous?.connection
      throw err
    s.waitForMove previous.channelId if previous?.connection is voice
    previous?.close voice
    departures.delete guild.id
    s.panel = new VoicePanel output,s
    s.voiceStatus = new VoiceStatus channel,s,statusCleanups,statusKey(guild.id,channel.id)
    s.hasAudience = -> guild.voiceStates.cache.some (state) -> state.channelId is channel.id and state.id isnt client.user.id and not state.member?.user.bot
    s.pendingMove = ->
      transfer = starts.get guild.id
      transfer.requestTail if transfer?.previous is s
    sessions.set guild.id,s
    # A concurrent /join can open this channel before the first /play is
    # acknowledged. Carry its place in line over to the new player as well.
    if pending and pending.previous is previous and pending.voiceId is channel.id
      admitRequests pending,s
      starts.delete guild.id
    s.advance()
    s
  announce = (i,s,text) ->
    result = await i.editReply text
    s.panel.bump() if not s.closed and sessions.get(i.guild?.id) is s and i.channelId is s.panel.channel.id
    result
  # Every modal belongs to its originating session. Only slash commands can
  # create a new player or move one after a successful request.
  play = (i,{modal,sourceSession,order,claim}) ->
    {guild,user,commandName:cmd,options} = i
    previous = sessions.get guild.id
    privateAdd = modal is 'queue'
    acknowledge = ->
      try
        await i.deferReply(if privateAdd then {flags:MessageFlags.Ephemeral} else undefined)
        true
      catch then false
    ack = acknowledge()
    respond = (content,accepted) ->
      return unless await ack
      return i.editReply {content,allowedMentions:{parse:[]}} if privateAdd
      if accepted then announce(i,accepted,content) else i.editReply(content)
    try
      text = if modal then i.fields.getTextInputValue('query') else options.getString(if cmd is 'playlist' then 'link' else 'query')
      return respond('Enter a song, album, artist or link.') unless text?.trim()
      req = parsePlayRequest text,not modal
      voice = voiceOf(i)
      unless voice?.channel or sourceSession
        return unless await ack
        voice = await guild.voiceStates.fetch(user.id,force:true).catch(->)
      return respond(joinFirst) unless voice?.channel?.type is ChannelType.GuildVoice
      voiceId = voice.channel.id
      q = if modal or cmd is 'play' then req.query else "#{cmd} #{req.query}"
      q = "album #{q}" if modal is 'album' and not /^album\s/i.test(q)
      pos = options?.getString('position')
      next = if pos then pos is 'next' else req.next or modal is 'next'
      # An uncached voice lookup may have outlasted a join to the same room.
      # Stop and guild removal cancel the opening before it can be adopted.
      if not previous and opening.get(guild.id)?.has(order)
        joined = sessions.get guild.id
        previous = joined if joined?.channelId is voiceId
      throw Error(requestExpired) unless samePlayer guild,previous,order
      s = previous if previous?.channelId is voiceId
      # A search in a different voice channel must not take over an idle
      # player, its history or its panel until a track can actually be added.
      unless s
        throw Error(wrongChannel) if sourceSession
        checkMove previous,voice.channel
        pending = starts.get guild.id
        unless pending and pending.previous is previous
          pending = {previous,voiceId,revision:previous?.queueRevision}
          starts.set guild.id,pending
        throw Error(wrongChannel) unless pending.voiceId is voiceId
      validate = ->
        s ?= pending?.admitted
        expected = s or previous
        throw Error(requestExpired) unless guild.available and not expected?.closed and samePlayer guild,expected,order
        throw Error(wrongChannel) unless listening i,voiceId
        throw Error(expired) if privateAdd and not claim.valid()
        throw Error(expired) if sourceSession and not privateAdd and retired(i,s.panel)
        unless s
          throw Error(requestExpired) unless starts.get(guild.id) is pending
          throw Error(wrongChannel) if previous?.queueRevision isnt pending.revision or previous?.panel.placement > order
          checkMove previous,voiceOf(i).channel
      join = -> s = connect i,voiceOf(i).channel
      findTracks = (showSearch) ->
        throw Error(requestExpired) unless await ack
        validate()
        join() unless s or previous
        showSearch() unless privateAdd
        if s and not privateAdd
          prepareDecoder() unless s.current or s.resumeUntil
          s.panel.show()
        preferred = suggestedAlbum i,q
        return lookup(q,preferred) if /^album /i.test(q)
        selected = preferred or suggestedSong(i,q) or await exactChoice(q)
        validate()
        lookup selected or q
      commit = ({collection,tracks}) ->
        validate()
        throw Error(queueFull) unless 0 < tracks.length <= QUEUE_LIMIT
        join() unless s
        prefix = s.playLabel(next)+' · '
        t.requestedBy = user.id for t in tracks
        # The live player shows holds and automatic retries. Keep the text channel quiet.
        throw Error(queueFull) unless s.enqueueMany tracks,undefined,next,collection
        s.panel.follow i.channel,order unless sourceSession
        [first] = tracks
        if collection
          count = if tracks.length < collection.total then "#{tracks.length} of #{collection.total}" else tracks.length
          name = trackLabel name:collection.name,externalUrl:collection.url
          return "#{prefix}#{name} · #{count} #{if tracks.length is 1 then 'track' else 'tracks'}\nFirst · #{trackLabel(first)}"
        entry = first.external and [s.current,...s.queue].find((t) -> t?.openSource is first.openSource)
        if entry?.resolving and caption = await pageTitle(first.external).catch(->)
          entry.describe({...caption,resolving:false}) if entry.resolving and not s.closed
        prefix+trackLabel(entry or first)
      message = await inRequestOrder s or pending,findTracks,commit,true
      message += '\nUse /resume to reconnect.' if s.resumeUntil and not s.reconnecting
      remember guild.id,q unless privateAdd or url q
      respond message,s
    catch err then respond friendlyError(err,cmd)
    finally
      claim.finish(await ack) if claim
      starts.delete guild.id if pending and not pending.requestTail and starts.get(guild.id) is pending
  privateMessage = (content) -> {content,flags:MessageFlags.Ephemeral,allowedMentions:{parse:[]}}
  whisper = (i,content) -> i.reply privateMessage(content)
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
    order = ++sequence
    # Use the same guild as the voice cache, start checks and connection.
    id = i.guild?.id ? i.guildId
    s = sessions.get id
    return dispatch(i,order,s) if s or not i.commandName
    waiting = opening.get id
    opening.set id,waiting = new Set() unless waiting
    waiting.add order
    try await dispatch i,order
    finally
      waiting.delete order
      opening.delete id if not waiting.size and opening.get(id) is waiting
  dispatch = (i,order,s) ->
    {guild,commandName:cmd} = i
    channel = voiceOf(i)?.channel
    unless panelAction = i.customId?.startsWith('k7:') and (i.isMessageComponent() or i.isModalSubmit())
      return unless command = commands.get(action = cmd)
      if i.isAutocomplete()
        {query,next} = parsePlayRequest i.options.getFocused(),true
        warm = cmd is 'play' and query.length>=3 and channel and not s?.current and not s?.resumeUntil
        prepareDecoder() if warm
        return autocomplete i,(if cmd is 'play' then query else "#{cmd} #{query}"),next,(audio.youtube if warm)
      return unless i.isChatInputCommand()
      refuse = (text) -> if cmd in ['queue','history','clear','status'] then whisper(i,text) else i.reply(text)
      return refuse('Server unavailable.') unless guild?.available
      return play(i,{order}) if command.options.length
      return refuse(joinFirst) unless channel?.type is ChannelType.GuildVoice
      return refuse(wrongChannel) if s and s.channelId isnt channel.id
      return refuse('Nothing playing.') unless s or cmd is 'join'
    else
      [,instance,action,param,target,token] = i.customId.split ':'
      queueAdd = action is 'submit' and param is 'queue'
      reject = (text) -> if queueAdd or action in ['view','list'] then whisper(i,text) else i.reply(text)
      return reject(expired) unless s and not s.closed and s.panel.instance is instance
      return reject(wrongChannel) unless channel?.id is s.channelId
      if queueAdd
        return reject(expired) unless i.isModalSubmit() and claim = claimQueueAdd i,s,target,token
        return play(i,{modal:param,sourceSession:s,claim})
      if i.isModalSubmit() and action isnt 'list'
        return reject(expired) if retired i,s.panel
        return if action is 'submit' and param in ['next','add','album'] then play(i,{modal:param,sourceSession:s}) else i.reply(expired)
    panel = s?.panel
    voiceId = channel.id
    refusal = ->
      return 'Server unavailable.' unless guild?.available
      return expired if s?.closed or not samePlayer guild,s,order
      return wrongChannel unless listening(i,voiceId) and (not s or s.channelId is voiceId)
    if panelAction
      if action is 'list'
        return browseQueue i,s,makeTrack, -> not refusal()
      return i.deferUpdate() if retired i,panel
      return i.showModal(addModal(panel,action is 'next',lastSearch(guild.id),action is 'album')) if action in ['add','next','album']
      {current,player} = s
      return i.deferUpdate() if action in ['skip','pause','resume'] and param isnt current?.id
      return i.deferUpdate() if action in ['pause','resume'] and s.connection?.state and s.connection.state.status isnt 'ready'
      return i.deferUpdate() if action is 'pause' and player.state.status isnt 'playing'
      return i.deferUpdate() if action is 'resume' and player.state.status isnt 'paused'
      return i.deferUpdate() if action is 'reconnect' and (not s.resumeUntil or s.reconnecting)
      return i.deferUpdate() if s.resumeUntil and action in ['pause','resume','skip','continue']
      if action in ['stop','reconnect'] and param isnt String(s.queueRevision ? 0)
        panel.update true
        return whisper i,'Queue changed. Check the player and try again.'
      next = nextUp s
      if action is 'skip' and target isnt (next?.id or 'end')
        panel.update true
        return whisper i,if next then "Queue changed · Next up · #{trackLabel(next)}" else 'Queue changed · No next track.'
      if action is 'view' and param in ['queue','held','history']
        return whisper i,reason if reason = refusal()
        return openQueue i,s,param
      return i.reply expired unless action in ['reconnect','stop','continue','pause','resume','skip']
    else
      return openQueue(i,s,cmd) if cmd in ['queue','history']
      return openQueue(i,s,'queue','confirm') if cmd is 'clear'
    reconnect = s?.resumeUntil and action in ['resume','reconnect','join']
    return whisper(i,'Already reconnecting.') if reconnect and s.reconnecting
    if s?.resumeUntil and action in ['skip','pause','status']
      return whisper i,disconnected
    switch action
      when 'nowplaying'
        await i.deferReply flags:MessageFlags.Ephemeral
        return i.editReply reason if reason = refusal()
        if panel.follow i.channel,order
          panel.show()
          panel.bump true
        return i.deleteReply().catch(->)
      when 'status'
        connection = s.connection
        permitted = -> voiceOf(i)?.channel?.permissionsFor?(i.user.id)?.has(PermissionFlagsBits.SetVoiceChannelStatus)
        statusRefusal = ->
          return reason if reason = refusal()
          return disconnected if s.resumeUntil or s.connection isnt connection
          return missingStatusPermission unless permitted()
        return whisper(i,missingStatusPermission) unless permitted()
        await i.deferReply flags:MessageFlags.Ephemeral
        return i.editReply reason if reason = statusRefusal()
        try result = await s.voiceStatus.toggle statusRefusal
        catch err
          result = if err.status is 403 or err.code in [50001,50013] then 'K7 needs permission to set the voice status.' else 'Couldn’t update the voice status. Try again.'
        return i.editReply result
    joining = reconnect or action is 'join'
    return whisper(i,missingVoicePermission) if joining and not canJoin channel

    # Bind slash commands to the same targets as the displayed controls. A
    # rejected acknowledgement has no effects. After it resolves, commit only
    # if this listener still controls the same player and the intended action.
    revision = s?.queueRevision
    track = s?.current?.id
    nextId = nextUp(s)?.id if action is 'skip'
    playback = s?.player.state.status
    if panelAction then await i.deferUpdate() else await i.deferReply()
    rejectControl = (reason) -> if panelAction then i.followUp(privateMessage(reason)) else i.editReply(reason)
    return rejectControl reason if reason = refusal()
    return if panelAction and retired i,panel
    changed = 'Queue changed. Check the player and try again.'
    if joining or action in ['stop','continue','shuffle'] or (action is 'resume' and not track)
      return rejectControl changed if s?.queueRevision isnt revision
    else
      return rejectControl disconnected if s.resumeUntil
      return rejectControl changed if track isnt s.current?.id or (action is 'skip' and nextId isnt nextUp(s)?.id)
      if action in ['pause','resume']
        return rejectControl disconnected if s.connection?.state and s.connection.state.status isnt 'ready'
        return rejectControl changed if playback isnt s.player.state.status
    if joining
      channel = voiceOf(i).channel
      return rejectControl missingVoicePermission unless canJoin channel
      try
        if reconnect
          unless s.reconnect(-> openVoice guild,channel)
            return rejectControl if s.closed then expired else friendlyError(null,'join')
          s.voiceStatus.watch()
          notice = 'Reconnecting to voice.'
        else
          s = connect i,channel
          notice = "Joined #{channel}."
      catch err then return rejectControl friendlyError(err,'join')
    else if action is 'stop'
      s.close()
      return i.editReply('Stopped playback.') unless panelAction
      return
    else if action is 'continue'
      panel.show() if s.resumeBatch param
      return
    else
      notice = controls[action] s
      unless notice
        return i.editReply(unavailable[action]) unless panelAction
        return
    s.panel.follow i.channel,order unless panelAction
    if panelAction and action is 'skip' then s.panel.show notice,target else s.panel.show()
    announce i,s,notice unless panelAction
  client.on Events.InteractionCreate,(i) -> handleCommand(i).catch (err) ->
    return if err.code in [10062,40060]
    return i.respond([]).catch(->) if i.isAutocomplete() and not i.responded
    console.error 'Command failed.',code(err)
    return if i.isAutocomplete() or i.replied
    # A deferred update would replace the public player or a newer queue page.
    message = 'Command failed. Try again.'
    return if i.deferred and (i.isMessageComponent() or i.customId?.split(':')[2] is 'list')
    return whisper(i,message).catch(->) unless i.deferred
    i.editReply(message).catch(->)
  client.on Events.VoiceStateUpdate,(before,after) ->
    s = sessions.get after.guild.id
    if after.id is client.user.id
      return s.voiceStateUpdate(before,after) if s
      return departures.get(after.guild.id)?.lateArrival after if after.channelId
    return unless s
    return if before.channelId is after.channelId
    if s.channelId in [before.channelId,after.channelId]
      s.advance() unless s.current
      s.panel.update() if s.queue.at(-1)?.batch?.held
  client.on Events.Raw,({t,d}) ->
    return unless t is 'VOICE_CHANNEL_STATUS_UPDATE'
    if previous = statusCleanups.get statusKey(d.guild_id,d.id)
      return previous.observe d.status
    s.voiceStatus.observe d.status if (s = sessions.get(d.guild_id))?.channelId is d.id
  client.on Events.GuildDelete,(guild) ->
    sessions.get(guild.id)?.close()
    cancelStarts guild
    departures.delete guild.id
  client.on Events.Error,(err) -> console.error 'Discord error.',code(err)
  {sessions,handleCommand,audio}
