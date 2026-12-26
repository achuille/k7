import {Routes} from 'discord.js'
import {playbackState} from './views.js'
permanent = (err) -> err.code in [50001,50013] or 400 <= err.status < 500 and err.status not in [408,429]
export class VoiceStatus
  constructor: (@channel,@session) -> @watch()
  watch: ->
    return if @session.closed or @started and not @uncertain
    @watched?.off? 'ready',@ready
    @watched = @session.connection
    return unless @watched?.once
    if @watched.state.status is 'ready' then queueMicrotask @ready
    else @watched.once 'ready',@ready
  ready: =>
    return if not @watched or @session.closed or @session.resumeUntil or @session.connection isnt @watched
    @watched = undefined
    return if @started and not @uncertain
    if @uncertain then @sync().catch(->) else @start().catch(->)
  observe: (status) ->
    # Discord can report an empty channel before K7 writes its first title.
    return unless status or @written or @inFlight or @foreign
    return if (status or null) in [@written,@inFlight,@uncertain?.status]
    @disable status
  disable: (@foreign) ->
    @checking = @uncertain = @written = @inFlight = undefined
    @started = true
    @enabled = false
    @timer = clearTimeout @timer
  update: ->
    if @watched and (@session.closed or @watched isnt @session.connection)
      @watched.off? 'ready',@ready
      @watched = undefined
    # A failed manual clear still needs cleanup even with titles turned off.
    return @timer = clearTimeout(@timer) unless @enabled or @uncertain
    return @sync().catch(->) if @session.closed
    @timer ?= setTimeout((=> @sync().catch(->)),200).unref()
  start: ->
    # A slow first read can outlive its transport. Only the live connection
    # can finish initialization or decide to preserve an existing status.
    connection = @session.connection
    check = @checking = Symbol()
    {status} = await @channel.client.rest.get Routes.channel(@channel.id)
    return false if check isnt @checking or @session.closed or @session.resumeUntil or @session.connection isnt connection
    @started = true
    return false if @enabled or status or @foreign
    @enabled = true
    @sync()
  toggle: ->
    return (if await @start() then 'Track status on.' else 'Channel status already in use.') unless @enabled
    @checking = undefined
    @enabled = false
    await @sync()
    'Track status off.'
  sync: ->
    @timer = clearTimeout @timer
    await @busy.catch(->) while @busy
    if @uncertain
      # A failed PUT may still have reached Discord. Reconcile before the
      # next write, and yield if somebody took over while K7 was away.
      connection = @session.connection
      return false if @session.closed or @session.resumeUntil or connection?.state and connection.state.status isnt 'ready'
      try {status:actual} = await (@busy = @channel.client.rest.get Routes.channel(@channel.id))
      catch err
        @disable() if @uncertain and @session.connection is connection and permanent(err)
        throw err
      finally @busy = undefined
      return false if not @uncertain or @session.closed or @session.resumeUntil or @session.connection isnt connection
      if actual and actual not in [@written,@uncertain.status]
        @observe actual
        return false
      @written = actual or null
      @uncertain = undefined
    {current,closed} = @session
    icon = {'Now playing':'♫ ',Paused:'⏸ ',Buffering:'Buffering · ',Reconnecting:'Reconnecting · '}[playbackState(@session)]
    status = if @enabled and not closed and not @session.resumeUntil and current and icon then (icon+current.name.replace(/[\r\n]/g,' '))[...200].toWellFormed() else null
    return @enabled if status is (@written ? null)
    @inFlight = status
    try
      await (@busy = @channel.client.rest.put Routes.channelVoiceStatus(@channel.id),body:{status})
      @written = status if @inFlight is status
      @enabled
    catch err
      if @inFlight is status and not @session.closed
        if permanent(err) then @disable() else @uncertain = {status}
      throw err
    finally @inFlight = @busy = undefined
