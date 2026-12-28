# Upgrading

Changes that need action from operators, newest first.

## Leagues filed under their usual group, and one FloRacing channel (#61)

**Breaking:** some event channels get a new group and a new `tvg-id`, and the
FloRacing spellings merge into one linear channel.

An event whose source spells out the league, or names only the sport, is now
filed under the usual league group:

| League from the source                                                                              | Group        |
| --------------------------------------------------------------------------------------------------- | ------------ |
| `Am. Football`, `American Football`, `National Football League`                                     | `NFL`        |
| `College Football`, `NCAA Football`, `CFB`                                                          | `NCAAF`      |
| `College Basketball`, `Men's College Basketball`, `NCAA Basketball`, `NCAA Men's Basketball`, `CBB` | `NCAAB`      |
| `Ice Hockey`                                                                                        | `NHL`        |
| `racing`, `Motorsports`                                                                             | `Motorsport` |
| StreamFree `football` with no league                                                                | `NFL`        |

The event `tvg-id` holds the league, so it changes with the group:
`evt-am-football-…` is now `evt-nfl-…`. The same game listed as `Am. Football`
by one source and `NFL` by another is now one channel with both sources.

On the linear side, `FloRacing`, `Flo Racing` and `FloRacing 24/7` are one
channel, `live:floracing` (it was `live:floracing-24-7` or `live:flo-racing`).
An `M3U_SOURCES` channel whose name reads as motorsport (FloRacing, NASCAR
Channel, Sky Sports F1) gets the group `Racing`, unless the source sets
`group`. Horse racing is no longer motorsport, so `EVENT_FILTER=motorsport`
drops it.

`EVENT_FILTER` still reads the league as the source gave it. `Am. Football`,
`Ice Hockey` and StreamFree's bare `football` name only the sport, so
`EVENT_FILTER=NCAAF` keeps a college game listed as `Am. Football` although
its group is now `NFL`, and `EVENT_FILTER=PWHL` keeps an `Ice Hockey` game.
A league that the source names, such as `NFL` or `NHL`, matches as before.

### What to do

1. **Dispatcharr:** refresh the M3U account. The groups with the old names
   empty out; remove them once the new groups show up.
2. **Recording and team rules:** change each rule that names an old group
   (`Am. Football`, `College Football`, `NCAA Basketball`, `Ice Hockey`,
   `racing`) to the new group. Add a rule for `Racing` if you record the
   motorsport channels. A rule keyed on an event channel id from before the
   upgrade no longer matches.
3. **Plex:** rescan the tuner's channels and re-map the guide of a FloRacing
   channel you mapped by hand.
4. **Timing:** upgrade outside a game window. An event channel that is live
   during the upgrade gets a new id, and a recording that points at the old
   channel can stop.

## Linear channels merged by network (#35)

**Breaking:** every linear (24/7) channel has a new `tvg-id`.

Linear channels used to be one per provider, with the id
`<provider>:<ref>`, for example `daddylive:44` or `fast:News1.us`. The same
network from two providers showed up as two channels.

They are now merged by network. Each merged channel has the id
`live:<network>`, for example `live:espn` or `live:nfl-redzone`, and every
provider that carries the network is one of its sources. When a source fails
or is below 720p, the next one plays automatically. Event channels are
unchanged.

### What to do

1. **Plex:** in Live TV & DVR, rescan the tuner's channels and re-map the
   guide. Channels mapped by the old ids lose their guide until re-mapped.
2. **Dispatcharr:** refresh the M3U account and the EPG source. Re-check any
   channel you mapped by hand to an EPG id, and remove the old
   `<provider>:<ref>` channels once the `live:` ones show up.
3. **Recordings and rules:** re-check any recording or series rule that points
   at a linear channel, and any Dispatcharr team rule keyed on a linear
   channel id. Rules keyed on event channels need no change.
4. **Bookmarks:** `/channel/<provider>:<ref>` stream URLs no longer exist. Use
   the URLs from the new `/channels.m3u`.

### Checking a channel

`GET /debug/sources/live:<network>` lists the sources merged into a channel,
in the order the next tune will try them.

If two different channels were merged, or one network was split, the key
rules and alias table are in `networkKey.js`, with the design in
`docs/design/stream-sources-and-ranking.md`, section 4.
