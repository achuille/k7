import {Routes} from 'discord.js'
import {playbackState} from './views.js'
permanent = (err) -> err.code in [50001,50013] or 400 <= err.status < 500 and err.status not in [408,429]
retryDelays = [1000,2000,4000,8000]
export class VoiceStatus
  constructor: (@channel,@session) -> @watch()
  live: (connection) ->
    not @session.closed and not @session.resumeUntil and not @session.movingFrom and
      @session.connection is connection and (not connection?.state or connection.state.status is 'ready')
  cancelCheck: ->
    @retryTimer = clearTimeout @retryTimer
    @checking = undefined
  unwatch: ->
    @watched?.off? 'ready',@ready
    @watched = undefined
  watch: ->
    @cancelCheck()
    @unwatch()
    return if @session.closed or @started and not @uncertain
    @watched = @session.connection
    return unless @watched?.once
    if @watched.state.status is 'ready' then queueMicrotask @ready
    else @watched.once 'ready',@ready
  ready: =>
    return unless @watched and @live @watched
    @unwatch()
    return if @started and not @uncertain
    if @uncertain then @sync().catch(->) else @start().catch(->)
  observe: (status) ->
    # Discord can report an empty channel before K7 writes its first title.
    return unless status or @written or @inFlight or @foreign
    return if (status or null) in [@written,@inFlight,@uncertain?.status]
    @disable status
  disable: (@foreign) ->
    @cancelCheck()
    @unwatch()
    @uncertain = @written = @inFlight = undefined
    @started = true
    @enabled = false
    @timer = clearTimeout @timer
  update: ->
    @unwatch() if @watched and (@session.closed or @watched isnt @session.connection)
    @watch() if @checking and not @live @checking.connection
    # A channel move can finish without a new transport Ready event.
    queueMicrotask @ready if @watched and @live @watched
    # A failed manual clear still needs cleanup even with titles turned off.
    return @timer = clearTimeout(@timer) unless @enabled or @uncertain
    return @sync().catch(->) if @session.closed
    @timer ?= setTimeout((=> @sync().catch(->)),200).unref()
  start: ({attempt=0,permitted} = {}) ->
    # A slow first read can outlive its transport. Only the live connection
    # can finish initialization or decide to preserve an existing status.
    @cancelCheck()
    connection = @session.connection
    return false unless @live connection
    @unwatch()
    check = @checking = {connection}
    try
      {status} = await @channel.client.rest.get Routes.channel(@channel.id)
      return false unless @checking is check and @live connection
    catch err
      if @checking is check and @live connection
        if permanent(err) then @disable()
        else if not @started and not permitted and delay = retryDelays[attempt]
          # A new track must neither restart the backoff nor be captured by
          # the timer. Read ownership again, then sync the current title.
          @retryTimer = setTimeout((=>
            return unless @checking is check
            @cancelCheck()
            @start({attempt:attempt+1}).catch(->) if @live connection
          ),delay).unref()
      throw err
    finally
      @checking = undefined if @checking is check and not @retryTimer
    return false if permitted and not permitted()
    @started = true
    return false if @enabled or status or @foreign
    @enabled = true
    @sync()
  toggle: (refusal = ->) ->
    unless @enabled
      return 'Track status on.' if await @start({permitted: -> not refusal()})
      return refusal() or 'Channel status already in use.'
    @cancelCheck()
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
      return false unless @live connection
      try {status:actual} = await (@busy = @channel.client.rest.get Routes.channel(@channel.id))
      catch err
        @disable() if @uncertain and @live(connection) and permanent(err)
        throw err
      finally @busy = undefined
      return false unless @uncertain and @live connection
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
