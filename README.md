# Kings of the Arena

A browser-based 3D sword-fighting prototype with a Node.js authoritative match server.

## Current implementation status

**Playable foundation (Milestone 1):**
- Three.js 3D arena, lighting, fog, procedural stone texture, torch lights and dust particles.
- Third-person follow camera, mouse look and lock-on toggle.
- WASD movement, sword attack, block/parry, dodge, jump and dropped-sword pickup.
- Socket.IO rooms, six-character private invite codes and public matchmaking queue.
- Server-owned HP, attack cooldowns, range/facing checks, parry window, body-part damage selection, disarm state and weapon pickup.
- Match result and disconnect notification.

**Not yet production complete:**
- Character models are procedural blockout meshes, not final high-quality art.
- Animations are early procedural poses; full motion-captured combat animation is not included.
- The current server movement/hitboxes are a prototype and need latency compensation, stronger anti-cheat, server-side physics, and load testing before public competitive deployment.
- The client currently uses a browser aim-height value to select among server-side vertical hitboxes. It is not yet full per-limb 3D physics collision.
- Mobile touch controls, reconnect/resume, persistent accounts, ranked matchmaking, full graphics presets, HDRI asset, motion blur and final cinematic grading remain future milestones.

## Requirements
- Node.js 20+ (tested runtime target: Node 22)
- npm 10+

## Install and run
```bash
npm install
npm run dev
```
Open http://localhost:5173. The Socket.IO server listens on port 3001.

For two local players, open the site in two separate browser windows. Create a private room in one and join with its invite code in the other. Public matchmaking is also available.

## Production build
```bash
npm run build
npm start
```
The client is built to `dist/`. Serve that directory with a static web host/CDN and run the Node server separately. Set `VITE_SERVER_URL` at client build time to the public Socket.IO server URL. Set `CLIENT_ORIGIN` on the server to a comma-separated allowlist of client origins.

Example server:
```bash
PORT=3001 CLIENT_ORIGIN=https://your-game.example node server/index.js
```

## Controls
- WASD: move
- Mouse: camera look (click canvas to capture pointer)
- Left mouse: attack
- Right mouse: hold block; a short initial window is a parry
- Shift: dodge
- Space: jump
- Q: toggle lock-on
- E: pick up a dropped sword

## Damage rules
- Head: 150
- Body: 35
- Arms: 20
- Legs: 20
- Starting health: 200

A disarm is only possible with an arm hit during the attacker's riposte window after a successful timed parry. The dropped weapon is synchronized through the server and can be recovered by either player.
