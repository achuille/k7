# K7

A self-hosted Discord music bot with a shared queue, automatic crossfades and volume leveling.

![Jane Remover playing in K7 with Aphex Twin, Ninajirachi and underscores in the queue](docs/player.gif)

## Play

Join a voice channel and type `/play` in the text channel where you want the player. Enter a title or paste a link.

| Command | Example |
| --- | --- |
| `/play` | Ninajirachi iPod Touch |
| `/album` | underscores Wallsocket |
| `/artist` | Kraftwerk |
| `/playlist` | A public Spotify, Apple Music, YouTube or SoundCloud link |

To hear Aphex Twin’s *Xtal* right after Jane Remover’s [*Census Designated*](https://music.apple.com/us/album/census-designated/1703895203?i=1703895346), choose **Play next**. Open **Queue** to move or remove tracks, or **History** to replay one.

Album and artist searches check Apple Music and Deezer in parallel. Use an artist, a partial title or initials, in either order. Try `/album jane remover revenge` or `/album daft punk ram`. Add `deluxe`, `live`, `EP` or `single` to narrow the results. For song suggestions, K7 waits for a short typing pause and checks both catalogs first. It keeps the displayed metadata for one minute. Entering the exact artist and title in either order selects the same result as clicking the first suggestion.

Apple Music and Deezer links supply track lists and metadata. Albums keep disc and track order. Artist links import up to ten distinct songs, keeping alternate single and album IDs for the same recording.

K7 resolves each recording separately. It matches whole albums on YouTube Music first, then tries other verified uploads, the artist’s Bandcamp page and SoundCloud. Every copy must have the same artist, title, version and length. DRM-protected streams are skipped.

Once a recording has played in full, K7 remembers its page and skips the search next time. If YouTube refuses searches, K7 pauses them and asks the other sources first.

A failed song stays at the end of the queue, even for a single request or a playlist of links. When the active queue finishes and someone is listening, each temporary failure gets one automatic retry after at least 45 seconds. Search failures wait for the service pause to end. Missing matches and length mismatches stay available for manual retry. Choose **Retry** or type `/resume` to retry the first group. New requests play first. If a recording fails, the player can link to the same track on Apple Music or Deezer. These links open the service outside Discord.

## Playback health

Open **Queue**, select a held track and choose **Retry track** to try just that entry. The player shows when an automatic retry is due. A short voice interruption pauses playback while Discord reconnects. K7 allows 20 seconds to reconnect. If the audio stream stalls for ten seconds during playback, K7 can use its one decoder retry to resume at the same position.

Run `/diagnostic` in K7’s voice channel for a private session summary. K7 counts a finish once the player drains the decoded audio. Recovered tracks are included in finishes. Failed attempts, skipped tracks, buffering and voice interruptions are counted separately. The counters reset when the session closes. They describe the player’s output and cannot confirm what each listener heard.

Use `/diagnostic albums:true` to download a private JSON report for your own album requests. Each track keeps its original position across retries. A verified finish requires a drained stream and both decoded and output durations within 10% of the requested duration, capped at two seconds. K7 keeps up to 1,000 tracks across the session in memory, dropping the oldest whole requests first. Closing the session clears the report.

## Local recordings

K7 checks your own files first. Set `MUSIC_LIBRARY` to a dedicated folder, or use the `music` folder in K7’s Home Assistant app configuration. Albums can keep their `Artist/Album/06 Title.flac` layout. K7 verifies the artist, album, title and duration. A subscription entry alone supplies no local audio.

You can also put files named by track ID at the root, such as `apple-1703895346.flac`, `spotify-<track-id>.mp3` or `deezer-<track-id>.m4a`. K7 accepts WAV and Ogg too. It checks the duration and ignores symbolic links.

## Run locally

Install Node.js 22.12+, FFmpeg, curl and [yt-dlp](https://github.com/yt-dlp/yt-dlp). Create a bot in the [Discord Developer Portal](https://discord.com/developers/applications).

```sh
npm ci
cp .env.example .env
```

Set `DISCORD_TOKEN` in `.env`, then run `npm start`. Set `K7_MEMORY` to a file path to keep remembered recordings after a restart. On first launch, K7 prints an invite link that requests Administrator access. Review the permissions before inviting it.

Run `npm test` to check playback and commands offline. The optional `npm run test:soak` runs four simultaneous 200-track queues for about three minutes. It uses synthetic WAV tones, FFmpeg, Opus and simulated Discord connections. It checks track order, frame counts and recovery from 160 injected failures without contacting music services.

## Home Assistant OS

On amd64, copy a clean checkout into [`/local_apps/k7`](https://contributors.home-assistant.io/apps/first-app/), refresh the app store and install K7. Set `discord_token` in the app configuration, then start the app.

K7 checks PyPI daily for a newer yt-dlp and switches after it starts correctly. Turn off `update_extractor` to keep the bundled version.

[Twemoji](https://github.com/jdecked/twemoji) by Twitter and contributors · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) · resized for the preview.
