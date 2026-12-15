export parsePlayRequest = (text,slash=false) ->
  query = text.trim()
  bare = slash and not query.includes(' — ') and not /^next to\b/i.test(query)
  next = /^(play\s+)?next\s+(.+)$/is.exec query
  if next and (bare or next[1]) then {query:next[2].trim(),next:true} else {query,next:false}
export inRequestOrder = (session,lookup,commit) ->
  refresh = -> session.panel?.update() unless session.current or session.closed
  turn = session.pendingMusic = Promise.allSettled [session.pendingMusic,Promise.resolve().then(lookup)]
  refresh()
  [,result] = await turn
  session.pendingMusic = undefined if session.pendingMusic is turn
  refresh()
  throw result.reason if result.status is 'rejected'
  commit result.value
