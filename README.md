# K7

A self-hosted Discord music bot with a shared queue, automatic crossfades and volume leveling.

![Jane Remover playing in K7 with Aphex Twin, Ninajirachi and underscores in the queue](docs/player.gif)

## Play

Join a voice channel and type `/play` in the text channel where you want the player. Enter the song or album name with the artist, or paste a link.

Try `/play Jane Remover Revengeseekerz` and choose **Album**. If the song and album share a name, the song comes first. You can also use **Play album** or **Add album** on the player.

| Command | Example |
| --- | --- |
| `/play` | Ninajirachi iPod Touch |
| `/album` | underscores Wallsocket |
| `/artist` | Kraftwerk |
| `/playlist` | A public Spotify, Apple Music, YouTube or SoundCloud link |

To hear Aphex Twin’s *Xtal* right after Jane Remover’s [*Census Designated*](https://music.apple.com/us/album/census-designated/1703895203?i=1703895346), choose **Play next**.

Album and artist searches check Apple Music and Deezer in parallel. Use an artist, a partial title or initials, in either order. Try `/album jane remover revenge` or `/album daft punk ram`. Add `deluxe`, `live`, `EP` or `single` to narrow the results. K7 keeps the displayed song metadata for one minute. If a selected album stops responding, K7 checks the other catalog for the same edition.

Apple Music and Deezer links supply track lists and metadata. Albums keep disc and track order. Artist links import up to ten distinct songs, keeping alternate single and album IDs for the same recording.

K7 resolves each recording separately. It matches whole albums on YouTube Music first, then tries other verified uploads, the artist’s Bandcamp page and SoundCloud. Every copy must have the same artist, title, version and length. DRM-protected streams are skipped.

Once a recording has played in full, K7 remembers its page and skips the search next time. If YouTube refuses searches, K7 pauses them and asks the other sources first.

## Share the queue

While you’re in K7’s voice channel, open **Queue** on the player or type `/queue` in chat. Only you see your page and selection. Changes to the order apply to everyone, and the public player stays on the current track. Each action updates your view. Choose **Refresh** to see other listeners’ changes or **Done** to dismiss the list.

### Find a request

Choose **My requests** to see what you added, or **Find** to search the titles and artists already in the queue. You can combine them. Enter part of a name or several words in any order. For example, `ete ile` also finds *Île d’Été*. The search stays on your private page and doesn’t contact a music service or change the shared order.

- Switch between **Queue** and **On hold** to keep your filters. **History** opens without them. The count shows how many entries match in the current tab. Numbers such as **#187** always refer to the full queue, including tracks on hold.
- Use **Go to page** to jump within the results. Select a match and choose **Show in queue** to see it among its neighbors. You can browse other pages or edit a track, then choose **Back to results** to return to the original match. If it’s gone, the results open without a selection.
- **Refresh** follows your selection if it’s still there. **Deselect** keeps the page and hides the track actions.
- Choose **My requests** again to show everyone’s requests. Submit **Find** with a blank field to clear the text, or choose **Reset filters** to return to the unfiltered list. Dismissing a form leaves the page as it was.

### Edit the queue

K7 waits for Discord to acknowledge a slash command, player button or private queue edit before changing playback or the queue. It then checks that you’re still in the right voice channel and that the action still applies. An expired interaction leaves the queue intact. Double-clicking a queue button applies the change once. If an edit goes through but its result doesn’t appear, choose **Refresh** to check the queue before trying again.

- Select a track to see who requested it, then choose **Play next** or **Remove**. Tracks on hold offer **Retry track** instead of **Play next**. Choosing another track retires the previous buttons. Other listeners can still edit different tracks at the same time. To use **Shuffle** or **Clear queue**, open the full queue with no selection or filters. **Shuffle** mixes only the upcoming tracks and leaves tracks on hold in order.
- Choose **Add** on your page to search privately. A delayed or failed selection leaves your form open, even on the same page. Opening another **Add** form replaces the previous one. Once Discord acknowledges **Done** on your current page, K7 closes it and cancels any pending addition, even while a selection is loading. Only you see the search result or error. Once accepted, the track and requester appear in the shared queue.
- Open **History** or type `/history` to add one of the last 20 tracks again.
- **Clear queue** and `/clear` ask for confirmation before removing all upcoming and held tracks. The current track stays. **Cancel** invalidates that confirmation immediately. If the queue changes before you confirm, review it again. Use `/stop` to end the session.

Private queue actions and refused commands leave the player in its original text channel. Use `/nowplaying` to bring it to another channel. A slower search started earlier can still add tracks without moving the player back. A refused `/play` from another voice channel keeps the idle player and its history intact. A form from a stopped session can’t add tracks to a new one.

## Recover playback

If a recording fails, K7 moves it to **On hold** and continues with the next track. Up to 200 held tracks can wait without using any of the 200 slots for new requests. Open **On hold** to see what went wrong, follow any available listening links or choose **Retry track** for one song. When the player offers **Retry**, it retries the displayed group.

K7 retries temporary failures automatically once, after at least 45 seconds. It waits for the active queue and any pending searches to finish, and for someone to be listening. The player shows the next retry even while other tracks are playing.

During buffering or a voice interruption, the player hides the estimated end time and keeps the track clock visible when the duration is known. K7 gives Discord up to 20 seconds to restore the connection and continue from the same position.

If the connection times out, K7 keeps the interrupted track and queue in memory for **five minutes**. In the original voice channel, choose **Reconnect & restart** (or **Reconnect** if no track was playing), `/resume` or `/join`. The interrupted track starts from the beginning. Searches can finish while disconnected and new requests wait for reconnection. Another failed attempt does not extend the deadline.

When K7 moves an idle player to another voice channel, the panel shows **Connecting** until Discord confirms the move. If the gateway refuses the move, the original player keeps its history. If the connection drops during an accepted move, K7 retries in the requested channel.

K7 recognizes delayed arrivals and disconnects from earlier voice connections, even across several failed attempts or a quick `/stop` followed by `/join`. The session ends and the queue is discarded if you stop K7, move it yourself, remove it from voice, restart the bot or let the deadline expire.

If the voice channel status is empty, K7 can show the current track there. Use `/status` with the **Set Voice Channel Status** permission to switch titles on or off for this session. The reply is private and your choice survives a reconnect.

If the initial status check fails temporarily, K7 retries after delays of 1, 2, 4 and 8 seconds. Changing tracks doesn’t restart these delays. K7 checks again after a disconnect interrupts the initial check or Discord reports a temporary error while clearing the title. It resumes updates if the status is empty or still shows K7’s last title.

After a quick restart in the same channel, K7 lets the previous player finish clearing its title before checking the status again. Playback can start in the meantime. A manual status takes precedence.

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

After `npm ci`, run `npm run test:queue` to check commands, permissions, expired interactions, simultaneous edits, queue limits and voice recovery offline. The tests use simulated Discord interactions, catalog responses and controlled timers. They require no bot credentials, audio or FFmpeg.

All three npm test commands preload a network guard before importing K7. An unmocked fetch, socket connection, DNS query or provider download fails the test run even if a fallback handles the error. To run one test file after building, use `node --import ./test/offline.js --test test/controls.test.js`.

Run `npm test` for the full offline suite, including audio playback. It runs up to three test files at once to limit CPU contention during the timing checks.

The optional `npm run test:soak` runs four simultaneous 200-track queues for about three minutes. It uses synthetic WAV tones, FFmpeg, Opus and simulated Discord connections. It checks track order, frame counts and recovery from 160 injected failures without contacting music services.

## Home Assistant OS

On amd64, copy a clean checkout into [`/local_apps/k7`](https://contributors.home-assistant.io/apps/first-app/), refresh the app store and install K7. Set `discord_token` in the app configuration, then start the app.

K7 checks PyPI daily for a newer yt-dlp and switches after it starts correctly. Turn off `update_extractor` to keep the bundled version.

[Twemoji](https://github.com/jdecked/twemoji) by Twitter and contributors · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) · resized for the preview.
