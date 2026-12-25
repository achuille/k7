import {ButtonStyle,ComponentType,escapeMarkdown,hideLinkEmbed,hyperlink,time,userMention} from 'discord.js'
{Primary,Secondary,Success,Danger} = ButtonStyle
export row = (components...) -> {type:ComponentType.ActionRow,components}
export clock = (s) -> "#{Math.floor(s/60)}:#{String(Math.floor(s%60)).padStart(2,'0')}"
export clip = (s,n) -> String(s)[...n].toWellFormed()
export hasArtistPrefix = (title,artist) -> title.toLowerCase().startsWith(artist.toLowerCase()+' - ')
export label = (name) -> escapeMarkdown clip(String(name).replace(/[\r\n]/g,' '),115)
export link = (t) -> t?.sourcePage or t?.permalink or t?.externalUrl or t?.catalogUrl
export trackLabel = (t) ->
  name = clip label(t.name).replace(/[\[\]]/g,'\\$&'),125
  if url = link(t) then hyperlink(name,hideLinkEmbed(url.replaceAll('>','%3E'))) else name
export skipMessage = (t,n) -> 'Skipped '+trackLabel(t)+(if n then ' → '+trackLabel(n) else ' · End of queue')
retryLabel = (session) ->
  at = session.nextRetry?()
  return unless Number.isFinite at
  if at <= Date.now() then 'Automatic retry when the queue is free' else "Next automatic retry #{time(Math.ceil(at/1000),'R')}"
export diagnostic = (session) ->
  {stats,queue,connection,player} = session
  waiting = queue.filter (t) -> t.batch?.held
  lines = [
    "**K7 · This session**"
    "Voice #{connection.state.status} · Player #{if player.state.rebuffering then 'buffering' else player.state.status}"
    "#{stats.finished} finished (#{stats.recovered} recovered) · #{stats.skipped} skipped"
    "#{stats.failed} failed playback attempts · #{stats.lookupFailures} failed lookups"
    "#{stats.stalls} buffering events · #{stats.disconnects} voice interruptions"
    "#{queue.length - waiting.length} queued · #{waiting.length} on hold"
  ]
  lines.push retryLabel(session) unless session.current
  lines.filter(Boolean).join '\n'
card = (embed,components) -> {allowedMentions:{parse:[]},components,embeds:[embed]}
buttons = (panel,specs...) ->
  components = for [id,text,style=Secondary,disabled=false,emoji] in specs.filter(Boolean)
    {type:ComponentType.Button,style,label:text,custom_id:"k7:#{panel.instance}:#{id}",disabled,emoji:({name:emoji} if emoji)}
  row components...
export playerCard = (panel) ->
  {player:{state:{status,rebuffering,resource}},current:t,queue,connection,failure,pendingMusic} = panel.session
  paused = status is 'paused'
  playing = status is 'playing'
  joining = connection and connection.state.status isnt 'ready'
  first = queue[0]?.batch
  held = first?.held
  retry = held and first.catalog
  issue = (if held then queue[0].issue or first.problem else failure) unless t or pendingMusic
  [state,color] = switch
    when joining then ['Connecting',0x5865f2]
    when paused then ['Paused',0xf3b754]
    when playing then [(if rebuffering then 'Buffering' else 'Now playing'),0xff501e]
    when t or pendingMusic then [(if t and not t.resolving then 'Loading' else 'Searching'),0x5865f2]
    when retry and queue.length is 1 and issue then [issue.reason,0xe44c59]
    when retry then ['Skipped tracks',0xf3b754]
    when held then ['Queue on hold',0xf3b754]
    when failure then [failure.reason,0xe44c59]
    else ['Ready',0x5865f2]
  fields = []
  lines = []
  controls = []
  title = t?.title or t?.name or issue?.name
  if held and not t and not pendingMusic
    count = queue.filter((song) -> song.batch is first).length
    lines.push issue?.reason or 'Couldn’t play' unless state is issue?.reason
    lines.push retryText if retryText = retryLabel panel.session
    action = if retry then "Retry #{count} #{if count is 1 then 'track' else 'tracks'}" else 'Continue with '+(queue[0].title or queue[0].name)
    controls.push buttons(panel,["continue:#{queue[0].id}",clip(action,65),Primary])
  if t
    lines.push label(t.artist) if t.artist and not hasArtistPrefix(title,t.artist)
    fields.push {name:'Requested by',value:userMention(t.requestedBy),inline:true} if t.requestedBy
    if t.duration and (playing or paused)
      elapsed = Math.min(t.duration,Math.max(0,(resource?.playbackDuration or 0)/1000))
      pos = Math.floor 14*elapsed/t.duration
      lines.push "#{clock(elapsed)}  #{'━'.repeat(pos)}●#{'─'.repeat(14-pos)}  #{clock(t.duration)}"
      if playing and not joining and not rebuffering and t.duration>elapsed
        fields.push {name:'Ends',value:time(Math.round(Date.now()/1000+t.duration-elapsed),'R'),inline:true}
    next = queue[0] unless held
    skip = if next then clip('Skip to '+(next.title or next.name),55) else 'Skip · End queue'
    toggle = if paused then ["toggle:#{t.id}",'Resume',Success,false,'▶️'] else ["toggle:#{t.id}",'Pause',Primary,not playing,'⏸️']
    controls.push buttons(panel,toggle,["skip:#{t.id}:#{next?.id or 'end'}",skip,Secondary,false,'⏭️'],['stop','Stop',Danger,false,'⏹️'])
  upcoming = queue.filter (song) -> if held then song.batch is first else not song.batch?.held
  waiting = ("#{i+1}. #{trackLabel(song)}" for song,i in upcoming[...3])
  waiting.pop() while waiting.join('\n').length>1024
  group = if retry then 'Skipped' else if held then 'On hold' else 'Up next'
  fields.push {name:"#{group} · #{upcoming.length}",value:waiting.join('\n')} if waiting.length
  add = if t then ['add','Add to queue',Success,false,'➕'] else ['add','Play',Success,false,'▶️']
  more = if t then ['next','Play next',Secondary,false,'⤴️'] else ['stop','Leave',Danger]
  controls.push buttons(panel,add,more,['view:queue:0',"Queue · #{queue.length}",Secondary,false,'🎵'])
  card {author:{name:state},color,title:(label(title) if title),url:link(t) or issue?.url,description:lines.join('\n\n') or undefined,fields},controls
export queueCard = (session,view='queue',index=0,selection) ->
  {current,player,panel,queue,history} = session
  prior = view is 'history'
  tracks = if prior then history else queue
  pages = Math.max 1,Math.ceil(tracks.length/10)
  page = Math.min Math.max(0,Number(index) or 0),pages-1
  start = page*10
  items = tracks.slice start,start+10
  selected = items.find (t) -> t.id is selection
  nav = [['view:player','Back to player',Primary]]
  nav.push ["view:#{view}:#{page-1}",'Previous',Secondary,not page],["view:#{view}:#{page+1}",'Next',Secondary,page is pages-1] if pages>1
  if prior then nav.push ['view:queue:0','Queue']
  else
    nav.push ['view:history:0','History'] if history.length
    nav.push ['add','Add',Success,false,'➕']
  controls = [buttons(panel,nav...)]
  if items.length
    placeholder = if prior then 'Choose a track to replay' else 'Choose a track to move or remove'
    options = for t,i in items
      {label:clip("#{start+i+1}. #{t.name}",100),value:t.id,default:t is selected,description:(clock(t.duration) if t.duration)}
    controls.push row({type:ComponentType.StringSelect,custom_id:"k7:#{panel.instance}:view:#{view}:#{page}:select",placeholder,options})
    key = ":#{page}:#{selected?.id}"
    actions = switch
      when selected and prior then [["replay#{key}",'Add to queue',Success]]
      when selected then [["promote#{key}",(if selected.batch?.held then 'Retry track' else 'Play next'),Primary,selected is tracks[0] and not selected.batch?.held],["remove#{key}",'Remove',Danger]]
      when prior then []
      when selection is 'confirm' then [["view:queue:#{page}",'Cancel'],["clear:#{page}","Clear all #{tracks.length} tracks",Danger]]
      else [tracks.length>1 and ['shuffle','Shuffle'],["view:queue:#{page}:confirm",'Clear queue']]
    controls.push buttons(panel,actions...) if actions.length
  state = {paused:'Paused',playing:'Playing'}[player.state.status] or 'Loading'
  now = "#{state} · #{trackLabel(current)}" if current
  issue = selected.issue?.reason if not prior and selected?.batch?.held
  total = tracks.every((t) -> t.duration) and tracks.reduce(((sum,t) -> sum+t.duration),0)
  list = for t,i in items
    "#{if selected is t then '▸ ' else ''}#{start+i+1}. #{trackLabel(t)}" + (if t.duration then '  '+clock(t.duration) else '') + (if t.batch?.held then ' · On hold' else '')
  text = list.join('\n') or (if prior then 'No history yet.' else 'Queue empty.')
  title = (if prior then 'History' else 'Up next')+" · #{tracks.length}"
  title += " · #{clock(total)}" if total
  title += "    #{page+1}/#{pages}" if pages>1
  card {color:(if prior then 0x7d74ef else 0xff501e),title,description:clip([now,issue,text].filter(Boolean).join('\n\n'),4096)},controls
