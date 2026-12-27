# Connect Sharkord to the local RPC helper

## Use the local connection to decide when to publish

The helper keeps receiving game activity over Discord IPC and relaying it as usual. It posts activity directly to Sharkord while a client for that server and account is connected on the same machine.

- [x] Listen on the first available port from `127.0.0.1:16460` to `127.0.0.1:16464`. The client tries the last working port first, then the rest. For pairing or publishing, keep probing until the helper confirms the current account. Use short timeouts and back off after a failed scan.
- [x] Verify the connection in Sharkord Desktop and in a browser. Check what happens when the browser asks for local network access or the server's CSP blocks the socket.
- [x] Keep manual linking and the download link available if local pairing fails.
- [x] Add linking from the client settings. Check the WebSocket origin and copy a command with a short, single-use code. The client supplies the server and account when it connects, then waits on the socket for the helper to open the pairing window. Verify the helper before sending the encrypted token. Keep token-based setup available for older helpers.
- [x] Track local connections separately for each server and account. A background tab counts while its socket is open. If a tab loses its connection to Sharkord, close its local socket and reconnect after Sharkord comes back.
- [x] Pause publishing and heartbeats when the last local socket closes. Wait five seconds after any kind of close. If a tab returns in that window, cancel the pending clear and send the current full snapshot. Otherwise, send one empty snapshot and stay paused until a client returns.
- [x] Send the clear and later snapshots through the same publishing task so a late clear cannot erase a newly published game. If the clear fails, let the server's existing heartbeat timeout expire the activity. Keep online and offline display rules in the client. The helper uses the local socket to decide whether to publish.

## Send activity and game events through the client

The local socket will also carry activity and game events. A connected client publishes through its Sharkord session. Keep direct publishing with a helper token available for compatibility.

- [ ] Generate a random UUID when the helper starts. Keep it in memory and share it with connected tabs over the local socket. The publishing tab forwards the UUID and helper version to Sharkord. Reuse the UUID across tab changes and reconnects until the helper exits.
- [ ] Give each tab its own random ID when the client loads. Send it with the client build and use it to identify the publishing tab when several tabs share a helper. Only the addressed tab should relay a game command.
- [ ] In Connected, distinguish direct helper requests from activity forwarded by a client. Keep the helper version red for direct connections and use the normal color for connections through a client. Determine the route on the server from how the activity arrived.
- [ ] Have the helper pick one connected tab per server and account to publish. If it closes or stops acknowledging messages, hand off to another tab and send the full current snapshot. The helper coordinates tabs, including tabs in separate browsers or in Sharkord Desktop.
- [ ] Keep one snapshot per helper UUID under the signed-in Sharkord account. Track the connection that currently publishes each snapshot. When another tab takes over for the same helper, replace the connection and snapshot together. Ignore late updates and disconnects from the previous connection.
- [ ] Show the member's activities together and keep track of their sources, even when two helpers report the same game. An empty snapshot, a disconnect, or a timeout clears only the current sender's activities. Expire each source independently in case a disconnect goes unnoticed.
- [ ] Check this with one tab on a desktop and two on a laptop. Both games should appear once. Close the publishing tab on the laptop and verify that the other tab takes over without duplicating the game. Disconnect the laptop and verify that the desktop game stays visible.
- [x] Route Join, Spectate, Ask to Join, Invite and game replies through the signed-in client and the local WebSocket. Keep prompts in Sharkord. Use the same command format for older helpers over HTTP. Reuse the delivery receipt across retries and tab changes so the same helper only sends a command to the game once.
- [ ] Once clients publish activity, route each game command to the tab that published the selected activity.
