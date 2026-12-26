import {ButtonStyle,ComponentType,escapeMarkdown,hideLinkEmbed,hyperlink,time,userMention} from 'discord.js'
import {filtered,queueMatch} from './queue-filter.js'
{Primary,Secondary,Success,Danger} = ButtonStyle
export row = (components...) -> {type:ComponentType.ActionRow,components}
export clock = (s) -> "#{Math.floor(s/60)}:#{String(Math.floor(s%60)).padStart(2,'0')}"
export clip = (s,n) -> String(s)[...n].toWellFormed()
export hasArtistPrefix = (title,artist) -> title.toLowerCase().startsWith(artist.toLowerCase()+' - ')
export label = (name) -> escapeMarkdown clip(String(name).replace(/[\r\n]/g,' '),115)
export link = (t) -> t?.sourcePage or t?.permalink or t?.externalUrl or t?.catalogUrl
export trackLabel = (t,display=t.name) ->
  name = clip label(display).replace(/[\[\]]/g,'\\$&'),125
  # Ten queue rows must still fit if a catalog returns long links.
  if url = link(t)
    linked = hyperlink name,hideLinkEmbed(url.replaceAll('>','%3E'))
    return linked if linked.length <= 300
  name
export skipMessage = (t,n) -> 'Skipped '+trackLabel(t)+(if n then ' → '+trackLabel(n) else ' · End of queue')
retryLabel = (session,track) ->
  at = session.nextRetry?(track)
  return unless Number.isFinite at
  return 'Automatic retry when the queue is free' if at <= Date.now()
  if session.current or session.pendingMusic
    return "Next automatic retry when the queue is free · no earlier than #{time(Math.ceil(at/1000),'T')}"
  "Next automatic retry #{time(Math.ceil(at/1000),'R')}"

# A player can still report Playing while its voice connection is down or
# its buffer is empty. All three surfaces use the state listeners can hear.
export playbackState = ({player,current,connection,stats,pendingMusic,resumeUntil,reconnecting,movingFrom}) ->
  return (if reconnecting then 'Reconnecting' else 'Voice disconnected') if resumeUntil
  return 'Connecting' if movingFrom
  {status,rebuffering} = player.state
  if status is 'autopaused' or connection?.state and connection.state.status isnt 'ready'
    return if stats?.disconnects or status in ['playing','paused','autopaused'] then 'Reconnecting' else 'Connecting'
  if current
    return 'Paused' if status is 'paused'
    return 'Buffering' if status is 'playing' and rebuffering
    return 'Now playing' if status is 'playing'
    return if current.resolving then 'Searching' else 'Loading'
  'Searching' if pendingMusic
card = (embed,components) -> {allowedMentions:{parse:[]},components,embeds:[embed]}
buttons = (panel,specs...) ->
  components = for [id,text,style=Secondary,disabled=false,emoji] in specs.filter(Boolean)
    {type:ComponentType.Button,style,label:text,custom_id:"k7:#{panel.instance}:#{id}",disabled,emoji:({name:emoji} if emoji)}
  row components...
interruptedCard = (panel) ->
  {current,queue,queueRevision,resumeUntil,interruptedAt,reconnecting,pendingMusic} = panel.session
  fields = []
  if current
    lines = [if reconnecting then 'This track will restart from the beginning.' else 'Reconnect to restart this track from the beginning.']
    lines.unshift "Interrupted at #{clock(interruptedAt/1000)}." if interruptedAt
    fields.push {name:'Requested by',value:userMention(current.requestedBy),inline:true} if current.requestedBy
  else if queue.length
    lines = [if reconnecting then 'Waiting for voice to resume the queue.' else 'Reconnect to resume the queue.']
  else lines = [if pendingMusic then 'Searching for your request.' else 'Queue empty.']
  subject = if current or queue.length then 'Queue' else 'Session'
  lines.push "#{subject} expires #{time(Math.ceil(resumeUntil/1000),'R')}."
  if queue.length
    first = ("#{i+1}. #{trackLabel(song)}"+(if song.batch?.held then ' · On hold' else '') for song,i in queue[...3])
    fields.push {name:"Queue · #{queue.length}",value:first.join('\n')}
  action = if reconnecting then 'Reconnecting…' else if current then 'Reconnect & restart' else 'Reconnect'
  controls = buttons panel,["reconnect:#{queueRevision}",action,Primary,reconnecting],['view:queue:0','Queue'],["stop:#{queueRevision}",'Stop',Danger]
  card {author:{name:playbackState(panel.session)},color:0xf3b754,title:(label(current.name) if current),url:link(current),description:lines.join(' '),fields},[controls]

export playerCard = (panel) ->
  return interruptedCard panel if panel.session.resumeUntil
  {player:{state:{status,resource}},current:t,queue,failure,pendingMusic,voiceDeadline} = panel.session
  playback = playbackState panel.session
  stop = "stop:#{panel.session.queueRevision ? 0}"
  paused = status is 'paused'
  playing = status is 'playing'
  joining = playback in ['Connecting','Reconnecting']
  first = queue[0]?.batch
  held = first?.held
  retry = held and first.catalog
  issue = (if held then queue[0].issue or first.problem else failure) unless t or pendingMusic
  due = panel.session.nextRetryEntry?() if queue.at(-1)?.batch?.held
  retryText = retryLabel(panel.session,queue[0]) if held and not t and not pendingMusic and (not due or due is queue[0])
  [state,color] = switch
    when playback is 'Now playing' then [playback,0xff501e]
    when playback in ['Paused','Buffering','Reconnecting'] then [playback,0xf3b754]
    when playback then [playback,0x5865f2]
    when retryText then ['Trying again soon',0x5865f2]
    when retry and queue.length is 1 and issue then [issue.reason,0xe44c59]
    when held then ['Queue on hold',0xf3b754]
    when failure then [failure.reason,0xe44c59]
    else ['Ready',0x5865f2]
  fields = []
  lines = []
  controls = []
  title = t?.title or t?.name or issue?.name
  lines.push "Waiting for voice until #{time(Math.ceil(voiceDeadline/1000),'T')}." if joining and voiceDeadline
  if held and not t and not pendingMusic
    count = queue.filter((song) -> song.batch is first).length
    lines.push issue?.reason or 'Couldn’t play' unless retryText or state is issue?.reason
    lines.push retryText if retryText
    action = if retry then "Retry #{count} #{if count is 1 then 'track' else 'tracks'}" else 'Continue with '+(queue[0].title or queue[0].name)
    controls.push buttons(panel,["continue:#{queue[0].id}",clip(action,65),Primary])
  if t
    lines.push label(t.artist) if t.artist and not hasArtistPrefix(title,t.artist)
    fields.push {name:'Requested by',value:userMention(t.requestedBy),inline:true} if t.requestedBy
    if t.duration and (playing or paused or status is 'autopaused')
      elapsed = Math.min(t.duration,Math.max(0,(resource?.playbackDuration or 0)/1000))
      pos = Math.floor 14*elapsed/t.duration
      lines.push "#{clock(elapsed)}  #{'━'.repeat(pos)}●#{'─'.repeat(14-pos)}  #{clock(t.duration)}"
      if playback is 'Now playing' and t.duration>elapsed
        fields.push {name:'Ends',value:time(Math.round(Date.now()/1000+t.duration-elapsed),'R'),inline:true}
    next = queue[0] unless held
    skip = if next then clip('Skip to '+(next.title or next.name),55) else if held then 'Skip track' else 'Skip · End queue'
    toggle = if paused then ["resume:#{t.id}",'Resume',Success,joining,'▶️'] else ["pause:#{t.id}",'Pause',Primary,joining or not playing,'⏸️']
    controls.push buttons(panel,toggle,["skip:#{t.id}:#{next?.id or 'end'}",skip,Secondary,false,'⏭️'],[stop,'Stop',Danger,false,'⏹️'])
  upcoming = queue.filter (song) -> not song.batch?.held
  holds = queue.length - upcoming.length
  if upcoming.length
    waiting = ("#{i+1}. #{trackLabel(song)}" for song,i in upcoming[...3])
    fields.push {name:"Up next · #{upcoming.length}",value:waiting.join('\n')}
  if holds
    schedule = retryLabel(panel.session,due) if due and (not retryText or due isnt queue[0])
    if schedule
      note = "#{trackLabel(due)} · #{schedule}"
    else if t or pendingMusic or holds>1
      note = (trackLabel(song) for song in queue[upcoming.length...upcoming.length+2]).join('\n')
    fields.push {name:"On hold · #{holds}",value:note} if note
    review = ['view:held:0',"On hold · #{holds}"]
  add = if t then ['add','Add to queue',Success,false,'➕'] else ['add','Play',Success,false,'▶️']
  more = if t then ['next','Play next',Secondary,false,'⤴️'] else [stop,'Leave',Danger]
  album = ['album',(if t then 'Add album' else 'Play album'),Secondary]
  controls.push buttons(panel,add,album,more,review,['view:queue:0',"Queue · #{queue.length}",Secondary,false,'🎵'])
  card {author:{name:state},color,title:(label(title) if title),url:link(t) or issue?.url,description:lines.join('\n\n') or undefined,fields},controls

export addLinks = (card,issue) ->
  return unless issue?.links?.length
  links = for {label:service,url} in issue.links[...5]
    {type:ComponentType.Button,style:ButtonStyle.Link,label:clip("Open in #{service}",80),url}
  card.components.push row links...

# Keep the displayed IDs alongside the private card. Filtering never changes
# the shared array, and queue positions are assigned before either filter.
export queuePage = (session,{view='queue',index=0,selection,notice,scope='0:0',filters={},returnTo}) ->
  {current,panel,queue,history} = session
  prior = view is 'history'
  filters = {} if prior and filtered(filters)
  active = filtered filters
  matches = queueMatch filters
  held = queue.filter((t) -> t.batch?.held).length
  tracks = if prior then history else queue
  count = if view is 'held' then held else tracks.length
  results = for t,i in tracks when (view isnt 'held' or t.batch?.held) and matches(t)
    {track:t,number:i+1}
  pages = Math.max 1,Math.ceil(results.length/10)
  position = results.findIndex ({track}) -> selection? and track.id is selection
  page = if position >= 0 then Math.floor(position/10) else Math.min(Math.max(0,Number(index) or 0),pages-1)
  start = page*10
  items = results.slice start,start+10
  selected = results[position]?.track
  confirm = selection is 'confirm' and view is 'queue' and not active and queue.length > 0
  numbered = active or view is 'held'
  for item in items
    {track:t,number} = item
    item.prefix = if numbered then "##{number} · " else "#{number}. "
    # An unresolved request can still have a generic display name. Show the
    # known title and artist that made it match, including artist-only entries.
    item.name = (t.title if active) or t.name or t.title or t.artist or 'Untitled'
    if active and t.artist and not item.name.includes(t.artist)
      item.name = "#{t.artist} — #{item.name}"
  prefix = "list:#{scope}"
  key = "#{prefix}:#{view}:#{page}"
  tab = (tabView,title) -> ["#{prefix}:#{tabView}:0:tab",title,(if tabView is view then Primary else Secondary),tabView is view]
  nav = [tab('queue','Queue')]
  nav.push tab('held',"On hold · #{held}") if held or view is 'held'
  nav.push tab('history','History'),["#{key}:refresh",'Refresh'],["#{key}:done",'Done']
  nav.push ["#{key}:add",'Add',Success,false,'➕'] if view is 'queue' and not queue.length and not active
  controls = [buttons(panel,nav...)]
  if items.length
    placeholder = if prior then 'Choose a track to replay' else if view is 'held' then 'Choose a track to retry or remove' else 'Choose a track to move or remove'
    options = for {track:t,prefix:mark,name} in items
      detail = [(clock(t.duration) if t.duration)]
      detail.push 'On hold' if t.batch?.held
      {label:clip(mark+name.replace(/[\r\n]/g,' '),100),value:t.id,default:t is selected,description:detail.filter(Boolean).join(' · ') or undefined}
    controls.push row({type:ComponentType.StringSelect,custom_id:"k7:#{panel.instance}:#{key}:select",placeholder,options})
  # Reserve a fifth row for cached listening links, even on a full held page.
  browse = []
  if not prior and not confirm and (count or active)
    browse.push ["#{key}:mine",'My requests',(if filters.mine then Primary else Secondary)],["#{key}:find",'Find',(if filters.query then Primary else Secondary)]
  if pages>1
    browse.push ["#{prefix}:#{view}:#{page-1}",'Previous',Secondary,not page]
    browse.push ["#{key}:jump",'Go to page'] unless prior
    browse.push ["#{prefix}:#{view}:#{page+1}",'Next',Secondary,page is pages-1]
  controls.push buttons(panel,browse...) if browse.length
  actions = []
  actions.push ["#{key}:reset",'Reset filters'] if active
  actions.push ["#{key}:results",'Back to results'] if returnTo
  if selected and prior
    actions.push ["#{key}:replay:#{selected.id}",'Add to queue',Success]
  else if selected
    actions.push ["#{key}:locate:#{selected.id}",'Show in queue'] if numbered
    actions.push ["#{key}:deselect",'Deselect']
    move = if selected.batch?.held then ["#{key}:retry:#{selected.id}",'Retry track',Primary] else ["#{key}:promote:#{selected.id}",'Play next',Primary,selected is queue[0]]
    actions.push move,["#{key}:remove:#{selected.id}",'Remove',Danger]
  else if confirm
    actions.push ["#{key}:cancel",'Cancel'],["#{key}:clear","Clear all #{count} #{if count is 1 then 'track' else 'tracks'}",Danger]
  else if view is 'queue' and not active and count
    actions.push ["#{key}:add",'Add',Success,false,'➕'],queue.length-held>1 and ["#{key}:shuffle",'Shuffle'],["#{key}:confirm",'Clear queue']
  controls.push buttons(panel,actions...) if actions.length
  state = playbackState session
  now = if current then "#{state} · #{trackLabel(current)}" else state
  details = []
  details.push "Requested by #{userMention(selected.requestedBy)}" if selected?.requestedBy
  if selected?.batch?.held
    issue = selected.issue
    details.push (clip(issue.reason,160) if issue?.reason),retryLabel(session,selected)
  list = for {track:t,prefix:mark,name} in items
    "#{if selected is t then '▸ ' else ''}#{mark}#{trackLabel(t,name)}" + (if t.duration then '  '+clock(t.duration) else '') + (if t.batch?.held and view isnt 'held' then ' · On hold' else '')
  empty = if active then 'No matches. Try Find or Reset filters.' else {history:'No history yet.',held:'No tracks on hold.',queue:'Queue empty.'}[view]
  text = list.join('\n') or empty
  title = {history:'History',held:'On hold',queue:'Queue'}[view]+" · "
  title += if active then "#{results.length} of #{count}" else count
  if not active and (prior or not held)
    total = tracks.every((t) -> t.duration) and tracks.reduce(((sum,t) -> sum+t.duration),0)
    title += " · #{clock(total)}" if total
  title += "    #{page+1}/#{pages}" if pages>1
  description = [now,details.filter(Boolean).join(' · '),text].filter(Boolean).join('\n\n')
  embed = {color:(if prior then 0x7d74ef else 0xff501e),title,description:clip(description,4096)}
  if active
    summary = [('My requests' if filters.mine),("“#{filters.query}”" if filters.query)]
    embed.author = {name:summary.filter(Boolean).join(' · ')}
  embed.footer = {text:'Numbers show positions in the full queue.'} if numbered and items.length
  result = card embed,controls
  if confirm
    notice = 'Clear the shared queue?'
    notice += ' This includes tracks on hold.' if held
    notice += ' The current track will keep playing.' if current and not session.resumeUntil
  result.content = notice or null
  addLinks result,issue
  enabled = new Set()
  for group in controls
    enabled.add c.custom_id for c in group.components when c.custom_id and not c.disabled
  display = {view,page,pages,filters,returnTo,enabled,selected:selected?.id,ids:items.map(({track}) -> track.id)}
  {card:result,display}

export queueCard = (session,view,index,selection,notice,scope,filters) ->
  queuePage(session,{view,index,selection,notice,scope,filters}).card
