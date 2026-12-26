export parsePlayRequest = (text,slash=false) ->
  query = text.trim()
  bare = slash and not query.includes(' — ') and not /^next to\b/i.test(query)
  next = /^(play\s+)?next\s+(.+)$/is.exec query
  if next and (bare or next[1]) then {query:next[2].trim(),next:true} else {query,next:false}
export inRequestOrder = (session,lookup,commit,quiet=false) ->
  # Private requests still reserve their place and survive voice interruptions.
  # Only public searches appear on the player while waiting for a result.
  refresh = -> session.panel?.update() unless quiet or session.current or session.closed
  turn = session.requestTail = Promise.allSettled [session.requestTail,Promise.resolve().then(lookup)]
  session.pendingMusic = turn unless quiet
  refresh()
  [,result] = await turn
  session.requestTail = undefined if session.requestTail is turn
  session.pendingMusic = undefined if session.pendingMusic is turn
  refresh()
  throw result.reason if result.status is 'rejected'
  commit result.value
