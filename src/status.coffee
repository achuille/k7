import {Routes} from 'discord.js'
import {playbackState} from './views.js'
export class VoiceStatus
  constructor: (@channel,@session) -> @watch()
  watch: ->
    return if @started or @session.closed
    @watched?.off? 'ready',@ready
    @watched = @session.connection
    return unless @watched?.once
    if @watched.state.status is 'ready' then queueMicrotask @ready
    else @watched.once 'ready',@ready
  ready: =>
    return if not @watched or @session.closed or @session.resumeUntil or @session.connection isnt @watched
    @watched = undefined
    @start().catch(->)
  observe: (status) ->
    return if (status or null) in [@written,@inFlight]
    Object.assign this, enabled:false,foreign:status,written:undefined,inFlight:undefined,timer:clearTimeout(@timer)
  update: ->
    if @watched and (@session.closed or @watched isnt @session.connection)
      @watched.off? 'ready',@ready
      @watched = undefined
    return @timer = clearTimeout(@timer) unless @enabled
    return @sync().catch(->) if @session.closed
    @timer ?= setTimeout((=> @sync().catch(->)),200).unref()
  start: ->
    # A slow first read can outlive its transport. Only the live connection
    # can finish initialization or decide to preserve an existing status.
    connection = @session.connection
    {status} = await @channel.client.rest.get Routes.channel(@channel.id)
    return false if @session.closed or @session.resumeUntil or @session.connection isnt connection
    @started = true
    return false if @enabled or status or @foreign
    @enabled = true
    @sync()
  toggle: ->
    return (if await @start() then 'Track status on.' else 'Channel status already in use.') unless @enabled
    @enabled = false
    await @sync()
    'Track status off.'
  sync: ->
    @timer = clearTimeout @timer
    await @busy.catch(->) while @busy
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
      @enabled = false
      throw err
    finally @inFlight = @busy = undefined
