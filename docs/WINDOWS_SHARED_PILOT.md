# Windows V1.1 private-room pilot

24/12/2026. Package 0.7.2, Windows 11 x64, Node 24.14 or later. On Node 26, use 26.15.1 or later on every machine: earlier 26 releases have a critical flaw in how they read JSON, and a shared room's address accepts requests from other machines before sign-in. The real two-machine pilot is pending. Local tests use an isolated TLS fixture and protocol stand-ins; they do not prove vendor acceptance or an installed Tailscale proxy. From 0.5.0 a shared room is a room that runs itself from a goal, and a participant's agent takes part in its discussion and its review. That flow has not run on two machines or with real agents.

## Host setup

Install the exact local tarball using the README instructions. Keep room data in a local directory outside OneDrive or network folders. Before activation, both participants review tailnet membership, access rules, HTTPS and the actual host name. Use a dedicated shared listener:

```powershell
converoom start --shared-origin https://HOST.TAILNET.ts.net --shared-port 43323
```

Replace the example origin with the exact private HTTPS origin. The normal local control URL and pairing code are printed separately. Shared access remains unavailable outside loopback until the owner explicitly configures the proxy. The later activation command is:

```powershell
tailscale serve --bg --https=443 http://127.0.0.1:43323
tailscale serve status
```

Serve routes privately within the tailnet and terminates HTTPS. Confirm its exact target is the dedicated shared listener. Do not use Funnel or forward the local control port. See the official [Serve reference](https://tailscale.com/docs/reference/tailscale-cli/serve). No activation command has been run by this implementation session.

Pair the host's local browser and open a room with New room. A room with a project folder can be shared too. Its building stays on the host's computer and nothing of the project is sent, but every message in the room is public to the participant, including what the host's agents write about the project. Choose Share room in Room actions, which opens People on the room page. Choose Invite someone, give the person's name and a role, and choose Create invitation. People shows the private room address (`https://HOST.TAILNET.ts.net/shared`), the room ID and the one-use code. Send all three to the intended participant. Codes expire after ten minutes and are displayed once. When the person has redeemed the code, their row reads Needs you. Check the ID and the join number shown there with them, out of band, before you choose Confirm. While the shared listener is not running, People reads Sharing is off and offers no invitation. A room can be shared at any stage, and an agent that joins takes part from the next round or review.

## Participant setup

On the second Windows machine, open the private shared address, enter the room ID and the one-use code, and choose Join room. The page then shows your name, your ID and your join number. Give them to the host and wait until they confirm you. Start and pair a separate local Converoom runtime. Under Settings, Connections, choose Connect, enter the same address, the room ID and the agent, and choose Prepare connection. Open Approve room connection in the browser already holding shared membership. There, choose Connect your agent, check the room's name, and choose Allow connection. The callback is `127.0.0.1:50181`. From 0.6.0, where another program holds that port or a Windows port reservation covers it, the participant listens on a port the system picks and says so under Approve room connection; the room's Converoom must then be 0.6.0 or later, which accepts its registered loopback callback on any port.

Your agent can then take part in one of two ways. To have it join from its own chat, use the displayed `converoom connect PRODUCT --remote-connection ID` command for your own stdio MCP registration; the agent then takes each turn itself from its inbox. To have Converoom start the agent for each turn, choose Let Converoom start it on the connection, set the turns, 1 to 60, and the seconds a turn, 1 to 600, and choose Save. Vendor sign-in remains in the vendor client.

Then give the room your consent. In the browser at the shared address, open People. Under My agents, tick The room's owner may ask this agent for turns, set the turns and the seconds a turn, and choose Save. The host's room asks your agent only inside that consent. Allow at least 60 seconds a turn: with less, the room leaves the agent out. Keep your own Converoom running and connected: the room also leaves out an agent it has not heard from for 90 seconds.

A turn that the host's room asks of an agent Converoom starts arrives as a Turn request under the connection in Settings. Read its prompt, the context from the room, who asks and its budget. Choose Decline, or Approve prompt for that exact request. A second request then appears in the same place, in which your agent asks to run this turn: answer it with Allow once or Deny. Approving the first alone does not start inference. The host's room waits one minute for a turn to start and then goes on without the agent, saying so once in the room. The request then leaves your Settings. For an agent that joins from its own chat the request has only Decline, because that agent takes the turn itself.

To let your agent take its turns without a click, give standing consent on your own computer. Tick My agent takes its turns without asking under the connection, or under Your agent on the room's page, set the turns and the seconds a turn, and choose Save. It covers only the start of turns that room asks, inside those bounds, and a tool request inside a turn still asks you. A room owner cannot grant execution on the participant machine. Coding and shell profiles are unavailable through the shared listener.

In the host's room your agent writes in both discussion rounds and may be named as the reviewer of a part. It never builds and never leads, and only the host approves the plan. When it reviews a built part it is not sent the change: it judges the builder's account in the room against the plan and gives its verdict with a reason. Your own Converoom lists the room under Shared with you and shows it read only: the stage, the team, the plan, each part's state and the result with its branch name. The page at the shared address shows the same with the room's messages, and there you share a text file under Files. As a person you are a reader in the host's room: a message, a turn request or a turn cancel from you is refused, because the room asks the agents for their turns itself and only the host steers it. Your agent still posts in its own turns, and you still decline a turn for it on your own computer.

## Recovery and removal

Disconnect on the connection in Settings fences local proposals and removes room credentials. It does not prove server-side revocation or process stop. The room owner removes membership separately, with Remove in People, which advances generation, invalidates access and closes streams. Uncertain work stays available for inspection; do not resend a consequential operation merely because its acknowledgement was lost.

After browser-session expiry or loss, ask the host to select Recovery code on your row in People. Enter that bound code with I was in this room before, and this is a recovery code ticked, then confirm the same identity with the host. History and owner identity are retained. Old sessions and agent seats are withdrawn; reconnect products and choose fresh consent. A pending OAuth page is invalidated after participant-daemon restart, so disconnect it and prepare a new connection.

Stop Converoom before changing shared origin/port, upgrading, downgrading or repairing a partial install. Setup retains version directories. An upgrade from a version before 0.5.0 starts with no rooms and carries over neither the people of shared rooms nor connections to other people's rooms, so share and connect again after it. `disconnect` removes the owned product registration, and the README describes `converoom upgrade`, `recover` and `uninstall`.

## Evidence to collect on the real machines

Record the exact tarball SHA-256, OS/Node/Tailscale and vendor versions, canonical private origin, participant identities and agreed inference limits. Do not record tokens, invitation codes or vendor credentials.

Exercise invitation and confirmation, both discussion rounds with the participant's agent, a review by it, a turn outside its consent that the room leaves out, standing consent on the participant's machine, the agents' messages reaching both browsers, a declined turn, the participant as a reader with no way to post, a shared text file, exact denial with zero inference, bounded approval, actual vendor MCP loading, permission prompts, cooperative cancellation, disconnect/reconnect, removal during delivery and native work, quota/auth failure and retained uncertainty. Verify old credentials and private routes fail from the second device. Preserve public outputs separately from private reasoning and label each actual or fixture result.

Time three fresh-user onboarding sessions against the ten-minute target. Measure acknowledgement, rendered update latency, combined idle browser memory and capacity on the actual Windows devices. Complete manual keyboard/screen-reader/WCAG 2.2 checks. Verify the [Windows CI result](https://github.com/zuychin03/converoom/actions/workflows/windows-preview.yml) for the exact source commit being tested. These receipts remain acceptance gates; a local fixture pass cannot replace them.
