# Connect Sharkord to the local RPC helper

## Stage 1. Direct publishing for older clients and helpers

The helper keeps receiving game activity over Discord IPC and relaying it as usual. It posts activity directly to Sharkord while a client for that server and account is connected on the same machine.

- [x] Listen on the first available port from `127.0.0.1:16460` to `127.0.0.1:16464`. The client tries the last working port first, then the rest. For pairing or publishing, keep probing until the helper confirms the current account. Use short timeouts and back off after a failed scan.
- [x] Verify the connection in Sharkord Desktop and in a browser. Check what happens when the browser asks for local network access or the server's CSP blocks the socket.
- [x] Keep manual linking and the download link available if local pairing fails.
- [x] Add linking from the client settings. Check the WebSocket origin and copy a command with a short, single-use code. The client supplies the server and account when it connects, then waits on the socket for the helper to open the pairing window. Verify the helper before sending the encrypted token. Keep token-based setup available for older helpers.
- [x] Track local connections separately for each server and account. A background tab counts while its socket is open. If a tab loses its connection to Sharkord, close its local socket and reconnect after Sharkord comes back.
- [x] Pause publishing and heartbeats when the last local socket closes. Wait five seconds after any kind of close. If a tab returns in that window, cancel the pending clear and send the current full snapshot. Otherwise, send one empty snapshot and stay paused until a client returns.
- [x] Send the clear and later snapshots through the same publishing task so a late clear cannot erase a newly published game. If the clear fails, let the server's existing heartbeat timeout expire the activity. Keep online and offline display rules in the client. The helper uses the local socket to decide whether to publish.

## Stage 2. Send activity and game events through the client

The helper sends activity to a local tab over WebSocket. The tab publishes through its signed-in Sharkord session and acknowledges each update after the server accepts it. The pairing token stays out of these requests. A fingerprint at registration lets the server reject a tab that still has an old pairing after Unlink.

Older helpers can still post directly. When an older tab shares a helper with a newer one, the helper pauses direct publishing and game replies through the older tab until the last new tab disconnects.

- [x] Generate a random UUID when the helper starts. Keep it in memory and share it with connected tabs over the local socket. The publishing tab forwards the UUID and helper version to Sharkord. Reuse the UUID across tab changes and reconnects until the helper exits.
- [x] Give each tab its own random ID when the client loads. Send it with the client build and use it to identify the publishing tab when several tabs share a helper. Only the addressed tab should relay a game command.
- [x] In Connected, distinguish direct helper requests from activity forwarded by a client. Keep the helper version red for direct connections and use the normal color for connections through a client. Determine the route on the server from how the activity arrived.
- [x] Have the helper pick one connected tab per server and account to publish. If it closes or stops acknowledging messages, hand off to another tab and send the full current snapshot. The helper coordinates tabs, including tabs in separate browsers or in Sharkord Desktop.
- [x] Keep one snapshot per helper UUID under the signed-in Sharkord account. Track the connection that currently publishes each snapshot. When another tab takes over for the same helper, replace the connection and snapshot together. Ignore late updates and disconnects from the previous connection.
- [x] Show the member's activities together and keep track of their sources, even when two helpers report the same game.
- [x] Route Join, Spectate, Ask to Join, Invite and game replies through the signed-in client and the local WebSocket. Keep prompts in Sharkord. Use the same command format for older helpers over HTTP. Reuse the delivery receipt across retries and tab changes so the same helper only sends a command to the game once.
- [x] Once clients publish activity, route each game command to the tab that published the selected activity.

### When a tab, device or account disconnects

- [x] When Sharkord emits `user:left`, the member's last session has closed. Immediately clear all their activities on the server and notify viewers. The five-second grace period for direct publishing does not apply here.
- [x] If the publishing tab closes and another tab takes over, keep the same helper's activities visible during the handoff. Ignore a late clear from the old tab.
- [x] If one device disconnects while the member stays online elsewhere, clear only that helper's snapshot. Accept an empty snapshot or a disconnect notice only from its current publishing tab.
- [x] Track heartbeats separately for each helper. If a tab crashes or loses its network connection without sending a final update, expire just that source. The helper sends a heartbeat every 10 seconds. It gives the tab 5 seconds to acknowledge an update before closing the socket and handing off. The server expires a silent connection after 30 seconds.
- [x] On connection or reconnect, have the publishing tab send the helper's current snapshot immediately. Do not wait for `user:joined` or replay changes that happened offline.
- [x] Keep hidden tabs connected. On freeze or page exit, try to close the connection immediately. Refresh the inbox and activity list on resume or restoration from the back-forward cache. Discard frames queued during a long sleep.
- [x] When a publisher closes and a standby is registered, allow up to 3 seconds for takeover. Clear the snapshot immediately if the last tab for that helper closes.

### Verify on two machines

Automated tests cover two simulated devices, multiple tabs, lost acknowledgements, stale updates, legacy delivery and account disconnects. The helper tests also exercise handoff over real loopback sockets.

- [ ] Test with one tab on a desktop and two on a laptop. Both games should appear once. Close the publishing tab on the laptop and verify that the other tab takes over without duplicating the game. Disconnect the laptop and verify that the desktop game stays visible. Close the last Sharkord session and verify that all activities disappear immediately. Reconnect after switching games offline and verify that only the current game appears.
- [ ] Repeat with a background tab, a frozen tab and a laptop waking from sleep. Check the timing in Connected and confirm that a returning tab picks up the latest game.
