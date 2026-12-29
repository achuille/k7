import {albumDetails} from './albums.js'
import {badge,buttonIcon,cursor,gold,orange,cream} from './theme.js'
import {hash} from 'node:crypto'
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
retryLabel = (session,track) ->
  at = session.nextRetry?(track)
  return unless Number.isFinite at
  if at <= Date.now() then 'Automatic retry when the queue is free' else "Next automatic retry #{time(Math.ceil(at/1000),'R')}"
card = (embed,components) -> {allowedMentions:{parse:[]},components,embeds:[embed]}
buttons = (panel,specs...) ->
  components = for [id,text,style=Secondary,disabled=false,key] in specs.filter(Boolean)
    emoji = buttonIcon panel,key
    {type:ComponentType.Button,style,label:text,custom_id:"k7:#{panel.instance}:#{id}",disabled,emoji}
  row components...
export playerCard = (panel) ->
  {player:{state:{status,rebuffering,resource}},current:t,queue,connection,failure,pendingMusic} = panel.session
  paused = status is 'paused'
  playing = status is 'playing'
  joining = connection and connection.state.status isnt 'ready'
  first = queue[0]?.batch
  held = first?.held
  upcoming = queue.filter (song) -> if held then song.batch is first else not song.batch?.held
  retry = held and first.catalog
  issue = (if held then queue[0].issue or first.problem else failure) unless t or pendingMusic
  retryText = retryLabel(panel.session,queue[0]) if held and not t and not pendingMusic
  [state,color,symbol] = switch
    when joining then ['Connecting',gold,'waiting']
    when panel.session.emptyRoom then ['Waiting for listeners',cream,'pause']
    when paused then ['Paused',cream,'pause']
    when playing and rebuffering then ['Buffering',gold,'waiting']
    when playing then ['Now playing',orange,'wave']
    when t or pendingMusic then [(if t and not t.resolving then 'Loading' else 'Searching'),gold,'waiting']
    when retryText then ['Trying again soon',gold,'retry']
    when retry and queue.length is 1 and issue then [issue.reason,orange,'retry']
    when retry then ['Skipped tracks',cream,'retry']
    when held then ['Queue on hold',cream,'retry']
    when failure then [failure.reason,orange,'retry']
    else ['Ready',gold,'cat']
  fields = []
  lines = []
  controls = []
  title = t?.title or t?.name or issue?.name
  if held and not t and not pendingMusic
    count = upcoming.length
    lines.push issue?.reason or 'Couldn’t play' unless retryText or state is issue?.reason
    lines.push retryText if retryText
    action = if retry then "Retry #{count} #{if count is 1 then 'track' else 'tracks'}" else 'Continue with '+(queue[0].title or queue[0].name)
    controls.push buttons(panel,["continue:#{queue[0].id}",clip(action,65),Primary,false,'retry'])
  if t
    lines.push label(t.artist) if t.artist and not hasArtistPrefix(title,t.artist)
    if t.release
      lines.push "**Album** · #{label(t.release.name)}  `#{albumDetails(t.release)}`"
    fields.push {name:'Requested by',value:userMention(t.requestedBy),inline:true} if t.requestedBy
    if t.duration and (playing or paused)
      elapsed = Math.min(t.duration,Math.max(0,(resource?.playbackDuration or 0)/1000))
      pos = Math.floor 14*elapsed/t.duration
      lines.push "#{clock(elapsed)}  #{'━'.repeat(pos)}#{cursor(panel)}#{'─'.repeat(14-pos)}  #{clock(t.duration)}"
      if playing and not joining and not rebuffering and t.duration>elapsed
        fields.push {name:'Ends',value:time(Math.round(Date.now()/1000+t.duration-elapsed),'R'),inline:true}
    next = queue[0] unless held
    skip = if next then clip('Skip to '+(next.title or next.name),55) else 'Skip · End queue'
    toggle = if paused then ["resume:#{t.id}",'Resume',Success,false,'play'] else ["pause:#{t.id}",'Pause',Primary,not playing,'pause']
    controls.push buttons(panel,toggle,["skip:#{t.id}:#{next?.id or 'end'}",skip,Secondary,false,'skip'],['stop','Stop & clear',Danger,false,'stop'])
  waiting = ("#{i+1}. #{trackLabel(song)}" for song,i in upcoming[...3])
  waiting.pop() while waiting.join('\n').length>1024
  group = if retry then 'Skipped' else if held then 'On hold' else 'Up next'
  fields.push {name:"#{group} · #{upcoming.length}",value:waiting.join('\n')} if waiting.length
  add = if t then ['add','Add to end',Success,false,'add'] else ['add','Play',Success,false,'play']
  more = if t then ['next','Add next',Primary,false,'next'] else ['stop','Leave',Danger,false,'stop']
  album = ['album',(if t then 'Add album' else 'Play album'),Success,false,'album']
  controls.push buttons(panel,add,album,more,['view:queue:0',"Queue · #{queue.length}",Secondary,false,'queue'])
  card {author:{name:state,icon_url:badge(panel,symbol)},color,title:(label(title) if title),url:link(t) or issue?.url,description:lines.join('\n\n') or undefined,fields},controls
# A confirmation belongs to this exact queue, even when its length stays the same.
export queueKey = (tracks) -> hash 'sha256',tracks.map((t) -> t.id).join(','),'base64url'
export queueCard = (session,view='queue',index=0,selection) ->
  {current,player,panel,queue,history} = session
  prior = view is 'history'
  tracks = if prior then history else queue
  pages = Math.max 1,Math.ceil(tracks.length/10)
  page = Math.min Math.max(0,Number(index) or 0),pages-1
  start = page*10
  items = tracks.slice start,start+10
  selected = items.find (t) -> t.id is selection
  nav = [['view:player','Back to player',Primary,false,'cat']]
  nav.push ["view:#{view}:#{page-1}",'Previous',Secondary,not page,'previous'],["view:#{view}:#{page+1}",'Next',Secondary,page is pages-1,'forward'] if pages>1
  if prior then nav.push ['view:queue:0','Queue',Secondary,false,'queue']
  else
    nav.push ['view:history:0','History',Secondary,false,'history'] if history.length
    nav.push ['add','Add to end',Success,false,'add']
  controls = [buttons(panel,nav...)]
  if items.length
    placeholder = if prior then 'Choose a track to replay' else 'Choose a track to move or remove'
    options = for t,i in items
      info = [(clock(t.duration) if t.duration)]
      if t.release
        info.push albumDetails(t.release),t.release.name
      {label:clip("#{start+i+1}. #{t.name}",100),value:t.id,default:t is selected,description:clip(info.filter(Boolean).join(' · '),100) or undefined}
    controls.push row({type:ComponentType.StringSelect,custom_id:"k7:#{panel.instance}:view:#{view}:#{page}:select",placeholder,options})
    key = ":#{page}:#{selected?.id}"
    actions = switch
      when selected and prior then [["replay#{key}",'Add to end',Success,false,'add']]
      when selected then [["promote#{key}",(if selected.batch?.held then 'Retry track' else 'Move to front'),Primary,selected is tracks[0] and not selected.batch?.held,(if selected.batch?.held then 'retry' else 'next')],["remove#{key}",'Remove',Danger,false,'remove']]
      when prior then []
      when selection is 'confirm' then [["view:queue:#{page}",'Cancel'],["clear:#{page}:#{queueKey(tracks)}","Clear all #{tracks.length} tracks",Danger,false,'clear']]
      else [tracks.length>1 and ['shuffle','Shuffle',Secondary,false,'shuffle'],["view:queue:#{page}:confirm",'Clear queue',Danger,false,'clear']]
    controls.push buttons(panel,actions...) if actions.length
  state = {paused:'Paused',playing:'Playing'}[player.state.status] or 'Loading'
  now = "#{state} · #{trackLabel(current)}" if current
  issue = retryLabel(session,selected) or selected.issue?.reason if not prior and selected?.batch?.held
  total = tracks.every((t) -> t.duration) and tracks.reduce(((sum,t) -> sum+t.duration),0)
  list = for t,i in items
    "#{if selected is t then '▸ ' else ''}#{start+i+1}. #{trackLabel(t)}" + (if t.duration then '  '+clock(t.duration) else '') + (if t.batch?.held then ' · On hold' else '')
  text = list.join('\n') or (if prior then 'No history yet.' else 'Queue empty.')
  title = (if prior then 'History' else 'Up next')+" · #{tracks.length}"
  title += " · #{clock(total)}" if total
  title += "    #{page+1}/#{pages}" if pages>1
  badgeUrl = badge(panel,if prior then 'history' else 'queue')
  card {color:(if prior then cream else gold),author:({name:title,icon_url:badgeUrl} if badgeUrl),title:(title unless badgeUrl),description:clip([now,issue,text].filter(Boolean).join('\n\n'),4096)},controls
