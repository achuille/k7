import {listeningLinks} from './catalog-search.js'
import {ComponentType,TextInputStyle,ButtonStyle} from 'discord.js'
import {discFor} from './artwork.js'
import {playerCard,queueCard,row} from './views.js'
export class VoicePanel
  constructor: (@channel,@session) ->
    Object.assign this,instance:crypto.randomUUID()[...12],retries:0
  follow: (channel) ->
    return if not channel or @channel.id is channel.id
    @channel = channel
    @bump true
  bump: (immediate=false) ->
    clearTimeout @bumpTimer
    return if @session.closed
    return @bumpTimer = setTimeout((=> @bump true),420).unref() unless immediate
    @revision = Symbol()
    @update()
  show: (@view='player',@page=0,@selection,@notice) ->
    clearTimeout @returnTimer
    @returnTimer = setTimeout((=> @show()),(if @notice then 8000 else 45000)).unref() if @notice or @view isnt 'player'
    @update true
  loadCover: (track) ->
    request = @coverRequest = new AbortController()
    data = await discFor(track,AbortSignal.any([request.signal,AbortSignal.timeout(10500)])).catch(->)
    return if request.signal.aborted or not data or @session.current isnt track
    @cover = {data,name:"k7-#{track.id}.gif",source:track.cover}
    @update()
  loadLinks: (issue) ->
    return unless issue?.artist and issue.title and issue.duration and not issue.links
    issue.links = []
    issue.links = await listeningLinks(issue,AbortSignal.timeout(1600)).catch(-> [])
    @update() if issue.links.length and not @session.closed
  update: (immediate=false) ->
    {closed,current,player} = @session
    [@bumpTimer,@returnTimer].forEach(clearTimeout) if closed
    if closed or @entry isnt current
      @coverRequest?.abort()
      @coverRequest = @coverFailed = undefined
      # Discord keeps attachments on edits. A short gap between songs may
      # clear the current entry while the same message still carries the GIF.
      @cover = if not closed and current?.cover and @uploaded?.source is current.cover then @uploaded
      @entry = current
    @loadCover current if not closed and current and not (@cover or @coverRequest or @coverFailed) and player.state.status is 'playing'
    return @dirty = true if @running
    clearTimeout @timer if immediate
    @timer = setTimeout(@render,(if immediate or not @message then 0 else 150)) if immediate or not @timer
  payload: (replace=false) ->
    card = if @view in ['queue','history'] then queueCard(@session,@view,@page,@selection) else playerCard(this)
    {current,queue,pendingMusic,failure,closed} = @session
    if not closed and @view is 'queue'
      issue = queue.find((t) => t.id is @selection and t.batch?.held)?.issue
    else if not closed and @view isnt 'history' and not current and not pendingMusic
      issue = if queue[0]?.batch?.held then queue[0].issue or queue[0].batch.problem else failure
    if issue
      @loadLinks issue
      if issue.links?.length
        links = for {label,url} in issue.links
          {type:ComponentType.Button,style:ButtonStyle.Link,label:"Open in #{label}",url}
        card.components.push row links...
    card.content = @notice or null
    card.components = [] if @session.closed
    card.embeds[0].thumbnail = {url:"attachment://#{@cover.name}"} if @cover
    if @cover isnt @uploaded or @cover and (replace or not @message)
      card.attachments = []
      card.files = [{attachment:@cover.data,name:@cover.name}] if @cover
    card
  render: =>
    return if @running
    [@timer,@tick].forEach clearTimeout
    Object.assign this,timer:undefined,running:true,dirty:false
    {channel,session,cover,message:previous,revision} = this
    replace = not previous or @published isnt revision
    try
      return await previous?.delete() if session.closed
      payload = @payload replace
      key = JSON.stringify [payload.content,payload.embeds,payload.components]
      return if not replace and key is @publishedCard and cover is @uploaded
      message = await (if replace then channel.send(payload) else previous.edit(payload))
      return replace and message.delete().catch(->) if channel isnt @channel or session.closed
      Object.assign this,{message,published:revision,publishedCard:key,uploaded:cover,retries:0}
      previous?.delete().catch(->) if replace
    catch err
      return if session.closed
      # An application emoji may have been deleted since startup.
      if err.code is 50035 and not @plain and payload?.components.some((row) -> row.components.some((b) -> b.emoji?.id))
        @plain = true
      else if cover and @cover is cover and err.code in [40005,50013,50035]
        @cover = undefined
        @coverFailed = true
      else if err.code is 10008 and not replace then @message = undefined
      else
        console.warn 'K7 panel unavailable.',err.code or err.name
        delay = 1000*2**(++@retries) if @retries<4
        return
      @dirty = true
    finally
      @running = false
      if @dirty then @update()
      else if not session.closed and (delay or session.player.state.status is 'playing')
        @tick = setTimeout((=> @update()),delay ? 12000).unref()
export addModal = (panel,next,prefill,album=false) ->
  action = if album then 'album' else if next then 'next' else 'add'
  adding = panel.session?.current
  custom_id: "k7:#{panel.instance}:submit:#{action}"
  title: if album then (if adding then 'Add album' else 'Play album') else if next then 'Play next' else if adding then 'Add to queue' else 'Play'
  components: [row {type:ComponentType.TextInput,custom_id:'query',style:TextInputStyle.Short,
    label:(if album then 'Album name or link' else 'Song, album, artist or link'),
    placeholder:(if album then 'Jane Remover Revengeseekerz' else if next then 'Aphex Twin Xtal' else 'Jane Remover Census Designated'),
    max_length:2048,required:true,value:(prefill?[...200] unless album)}]
