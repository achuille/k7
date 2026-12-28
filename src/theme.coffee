export gold = 0xffda65
export orange = 0xff5429
export cream = 0xfff9e6

# Application emoji IDs belong to one installation. Names travel with the artwork.
icon = (panel,key) ->
  return unless key and not panel.plain
  panel.channel?.client?.application?.emojis?.cache?.find (e) -> e.name is "k7_#{key}" and e.available isnt false

export badge = (panel,key) ->
  emoji = icon panel,key
  if emoji then "https://cdn.discordapp.com/emojis/#{emoji.id}.png?size=64"

export cursor = (panel) ->
  if paw = icon panel,'paw' then "<:#{paw.name}:#{paw.id}>" else '●'

export buttonIcon = (panel,key) ->
  if item = icon panel,key
    return {name:item.name,id:item.id}
  fallback = {play:'▶️',pause:'⏸️',skip:'⏭️',stop:'⏹️',queue:'🎵',add:'➕',next:'⤴️'}[key]
  {name:fallback} if fallback
