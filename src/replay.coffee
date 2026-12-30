import {Readable} from 'node:stream'
import {LRUCache} from 'lru-cache'
maxEntrySize = 8*1024*1024
block = 64*1024
export class ReplayCache extends LRUCache
  constructor: ->
    super {max:128,maxSize:2*maxEntrySize,maxEntrySize,ttl:600000,ttlAutopurge:true}
    @freeBlocks = @maxSize / block
  get: (key,signal,describe) ->
    signal.throwIfAborted()
    return unless item = super key
    describe? {...item.details}
    Readable.from item.chunks,{objectMode:false,signal}
  capture: (key,stream,signal,meta) ->
    copy = (entries) ->
      chunks = []
      size = 0
      # Bound unfinished copies separately from the LRU. A full cache must
      # never stall the source or drop audio going to the decoder.
      release = ->
        entries.freeBlocks += chunks.length
        chunks = null
      try
        for await chunk from stream
          signal.throwIfAborted()
          if chunks
            capacity = Math.min maxEntrySize,(entries.freeBlocks+chunks.length)*block
            release() if meta?.filesize>maxEntrySize or size+chunk.length>capacity
          offset = 0
          while chunks and offset<chunk.length
            start = size % block
            unless start
              chunks.push Buffer.allocUnsafeSlow block
              entries.freeBlocks--
            n = Math.min block-start,chunk.length-offset
            chunks.at(-1).set chunk.subarray(offset,offset+n),start
            offset += n
            size += n
          yield chunk
        # Extractor metadata can arrive on stderr after the first audio bytes.
        return if meta?.filesize and size isnt meta.filesize
        if size and chunks and not signal.aborted and meta?.sourcePage and meta.duration>0
          chunks.push Buffer.from(chunks.pop().subarray(0,last)) if last = size % block
          entries.set key,{chunks,details:{...meta}},{size}
      finally release() if chunks
      return
    Readable.from copy(this),{objectMode:false,signal}
