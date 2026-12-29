import {within} from './metadata.js'
import {normalize, queryFilter} from './discovery.js'

# Keep symbols that are meaningful release names, including when typed alone.
symbols = {'†':' cross ','✝':' cross ','♡':' heart ','♥':' heart ','∞':' infinity '}
export albumText = (text) -> normalize text.replace /[†✝♡♥∞]/g,(symbol) -> symbols[symbol]

export releaseYear = (date) -> /(?:^|\s)([12]\d{3})(?=-|\s|$)/.exec(date)?[1]

export albumDetails = ({year,count,clean}) ->
  year = releaseYear year
  amount = "#{count} #{if count is 1 then 'track' else 'tracks'}" if Number.isSafeInteger(count) and count>0
  [year,amount,('Clean' if clean)].filter(Boolean).join ' · '

# Discord autocomplete accepts one plain-text name. Reserve the entire edition
# suffix before clipping, even if the title alone would use the 100 characters.
export albumLabel = (name,info) ->
  detail = albumDetails info
  suffix = if detail then "  [#{detail}]" else ''
  name = name.replace(/\s+/g,' ').trim()
  limit = 100-suffix.length
  if name.length>limit
    name = name[...limit-1].replace(/[\uD800-\uDBFF]$/,'').trimEnd()+'…'
  name+suffix

# Only enrich visible rows. Stop promptly when the user types again, and
# keep the original label if a catalog is slow or its listing is missing.
export fillAlbums = (rows,signal,lookup) ->
  deadline = within 320,signal
  cursor = 0
  fill = ->
    while cursor < rows.length and not deadline.aborted
      i = cursor++
      try rows[i] = await lookup rows[i],deadline
      catch then continue
    return
  await Promise.all (fill() for i in [0...Math.min(3,rows.length)])
  rows

export albumInfo = (row,apple,title) ->
  count = if apple then row.trackCount else row.nb_tracks
  year = releaseYear(row.releaseDate or row.release_date)
  format = row.record_type or / - (ep|single)$/i.exec(title)?[1].toLowerCase()
  format ?= if count is 1 then 'single' else 'album'
  {format,year,count,clean:row.collectionExplicitness is 'cleaned'}

variants = /\b(deluxe|anniversary|expanded|live|remix(?:es)?|karaoke|tribute|instrumental|bonus|special|super|plus|demo|acoustic|sped up|slowed)\b/g
# Stores label the usual edition of an older album as a remaster or an anniversary issue.
EDITION = /\s*[(\[][^)\]]*\b(?:remaster(?:ed)?|deluxe|anniversary|expanded|edition|version|\d{4} mix)\b[^)\]]*[)\]]/gi
# Never play a tribute in place of the album it covers.
TRIBUTE = /\b(?:tribute|karaoke|renditions of|lullaby versions?|made famous|cover version)\b|\bcover$/
abbreviate = (title) ->
  words = title.split ' '
  i = words.findIndex (word) -> /^\d+$/.test(word) or word in ['deluxe','edition','remastered','anniversary']
  i = words.length if i is -1
  return '' if i < 3
  [words[...i].map((w) -> w[0]).join(''),words[i...]...].join ' '

# Score the two fields separately. Matching an artist's name inside another
# artist's release title is weaker than matching both artist and album.
export rankAlbums = (term,rows) ->
  query = albumText term
  return [] unless query
  matches = queryFilter query
  terms = query.split ' '
  numbers = query.match(/\b\d+\b/g) or []
  # A cover act can put the requested artist's name in its release title.
  named = (artist) -> artist.length > 2 and " #{query} ".includes(" #{artist} ")
  requested = rows.some (row) -> named albumText(row.artist)
  hits = []
  for row in rows
    {format,year} = row
    artist = albumText row.artist
    original = row.title.replace(/ - (EP|Single)$/i,'')
    title = albumText original
    continue unless artist
    continue if TRIBUTE.test(title) and not TRIBUTE.test(query)
    label = if format in ['single','ep'] then format else ''
    full = [artist,title,label,year].filter(Boolean).join ' '
    continue unless numbers.every (n) -> n in full.split(' ')
    abbr = abbreviate title
    plain = original.replace EDITION,''
    names = [title,abbr,(albumText(plain) if plain isnt original)].filter(Boolean)
    # Both services may list a symbolic debut under the artist's own name.
    if title is artist and row.rank is 0 and query in ["#{artist} cross","#{artist} heart","#{artist} infinity"]
      symbol = query.slice(artist.length+1)
      related = rows.some (r) -> albumText(r.artist) is artist and /^[†✝♡♥∞]/.test(r.title) and albumText(r.title).startsWith(symbol+' ')
      if related and rows.some((r) -> r.apple isnt row.apple and not r.rank and albumText(r.artist) is artist and albumText(r.title) is title)
        names.push query.slice(artist.length+1)
        full += ' '+names.at(-1)
    continue unless matches full,abbr
    q = query
    q = q.slice(0,-5) if year and q.endsWith(' '+year) and not title.includes(year)
    q = q.slice(0,-label.length-1) if label and q.endsWith(' '+label)
    exact = names.some (s) -> q in ["#{artist} #{s}","#{s} #{artist}"]
    prefix = names.some (s) -> s.startsWith(q) or "#{artist} #{s}".startsWith(q) or "#{s} #{artist}".startsWith(q)
    parts = if q is query then terms else q.split(' ')
    joint = q isnt artist and artist.split(' ').some((w) -> w in parts) and title.split(' ').some((w) -> w in parts)
    score = switch
      when exact then 190
      when q in names then 140
      when prefix then 95
      when joint then 80
      when q is artist then 70
      else 40
    score -= 65 if format is 'single' and not /\bsingle\b/.test query
    score -= 20 if format is 'ep' and not /\bep\b/.test query
    score -= 35 if (title.match(variants) or []).some((w) -> not query.includes(w))
    score -= 90 if requested and not named(artist) and not artist.split(' ').some((w) -> w.length > 2 and w in terms)
    score -= 8 if /\bremaster(?:ed)?\b/.test(title) and not /\bremaster/.test query
    score -= row.rank
    key = JSON.stringify [artist,title or row.title,format]
    hits.push {...row,key,score}
  hits.sort (a,b) -> b.score-a.score or a.rank-b.rank or b.apple-a.apple
  # Keep a longer edition visible beside a clean release with fewer tracks.
  if (top = hits[0])?.clean and top.count
    base = albumText top.title.replace(EDITION,'')
    alternate = hits.find (hit) ->
      hit.count > top.count and hit.format is top.format and albumText(hit.artist) is albumText(top.artist) and
        albumText(hit.title.replace(EDITION,'')) is base and hit.key isnt top.key
    if alternate
      hits.splice hits.indexOf(alternate),1
      hits.splice 1,0,alternate
  hits
