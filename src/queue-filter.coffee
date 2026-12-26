# A queue search only looks at labels already attached to this session.
# Fold Latin accents without dropping vowel signs in other writing systems.
fold = (text) ->
  text.normalize('NFKD').toLowerCase().replace(/(\p{Script=Latin})\p{M}+/gu,'$1').normalize('NFC').replace(/[’‘]/g,"'")

export queryLimit = 100
export filtered = ({mine,query}) -> Boolean(mine or query)
export queueMatch = ({mine,query}) ->
  words = fold(query).split(/\s+/u) if query
  (track) ->
    return false if mine and track.requestedBy isnt mine
    return true unless words
    text = fold [track.name,track.title,track.artist].join(' ')
    words.every (word) -> text.includes word
