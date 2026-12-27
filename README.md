# Blackout Archive · 停电档案馆

[中文说明](README.zh-CN.md)

A first-person 3D horror game written in [Blood](https://blood-lang.org),
drawn with WebGPU. Everything except the thinnest possible host shell
lives in Blood and compiles to one freestanding wasm module that imports
nothing: the maze, player movement and collision, the thing that hunts
you (BFS pathfinding over the stacks), flashlight battery and flicker,
win/lose — and also the procedural modeling of the archive (shelves,
furniture, props, the thing), furnishing, animation, camera/model/shadow
matrices, point-light selection, and all audio synthesis (drone, room
air, fluorescent hum, drips, distant clangs, footsteps, torch clicks,
paper rustle, the thing's breathing, heartbeat) as PCM the host merely
plays. The page feeds input, uploads the mesh once, and renders three
passes from separate WGSL files: torch shadow depth, an HDR scene
(hemisphere ambient, wide flickering flashlight cone with spill and
shadowed beam, real point lights for the lit ceiling/desk lamps, glowing
pickups and exit, emergency-light flash bursts, fog), and a post pass
(bloom, exposure, gamma, vignette, film grain). No assets.

**Play:** https://monikalnbo.github.io/blackout-archive/

![Archive corridor: shelves, file cabinet, battery, and it](docs/screenshot.png)
(needs a WebGPU browser — current Chrome / Edge)

## Story

2 a.m., the basement archive loses power. You are the night clerk. Recover
the five files scattered through the stacks and bring them back to the
exit. Something walks between the shelves. It hears running and sees
torchlight — the worse your light flickers, the closer it is.

## Controls

| Key | Action |
|---|---|
| W A S D / arrows | move |
| Mouse | look (click to capture) |
| Shift | run (loud) |
| F | flashlight on/off |
| R | restart |

Walking over a glowing amber drawer collects a file; green cells refill
the flashlight. Collect all five, then reach the green exit sign. If it
touches you, the run ends.

## Architecture

- `src/*.blood` — the game and everything in it. `world.blood` owns the
  maze (ASCII map), simulation and monster AI; modeling, furnishing and
  animation of every part (shelf uprights, boards, cornice moulding,
  books and archive boxes; desk and chair, card catalog, ladder, cart,
  radiator, wall clock, notice board, extinguisher, hanging lamps, floor
  tiles, ceiling beams and pipes; file cabinets, batteries, the exit
  door and the monster as animated dynamic parts) also live in Blood, as
  do camera/model/shadow matrices, the 12-light selection, torch
  flicker, HUD message codes and PCM audio synthesis. `root.blood` is
  the FFI surface: `ba_new`, `ba_mesh_len` / `ba_mesh` (all vertices,
  11 floats each, copied out once), `ba_step` (input in, draw count
  out), `ba_read` (globals / model matrices / draws / lights / audio
  events), `ba_pcm_len` / `ba_pcm`, plus `ba_frame` / `ba_map` for
  tests. `math.blood` is small f32 helpers. Blood toolchain pinned to
  0.0.24 in `package.blood`. Materials (wood grain, metal, paper, tile,
  book cloth, plaster) are procedural in the shader — no textures.
- `docs/host.js` — the thinnest shell: WebGPU setup, fetch the WGSL
  files, upload the mesh once, per frame step the game and read back
  small buffers (globals, lights, matrices, draws, events), render the
  passes, pointer-lock input, DOM HUD, and play the PCM loops/events
  Blood synthesized. No modeling, matrix math, light selection or
  waveform synthesis in JS. The API layout is documented at the top of
  the file.
- `docs/shaders/` — `shadow.wgsl` (1024 torch shadow depth),
  `scene.wgsl` (HDR lighting into rgba16float, PCF shadow on the torch
  beam), `post.wgsl` (bloom, exposure, gamma, vignette, grain).
- `docs/blackout.wasm` — checked in so GitHub Pages serves the game
  without a build step. Rebuild with `./build.sh` (needs Blood 0.0.24
  and LLD).
- `tools/test.mjs` — headless gameplay test: instantiates the wasm in
  Node, checks mesh/step/read/PCM, reads the maze back, and autopilots
  (BFS + steering through the real input surface) to a file, asserting
  movement, collision, monster patrol, pickup/restart events.
  `tools/model-test.mjs` validates the mesh data itself (vertex count,
  material coverage, finite coordinates, draw ranges, finite matrices).
  CI builds the wasm from source and runs both.

The Blood + WebGPU route and the modeling approach (primitive meshes,
furniture modeled piece by piece, furnishing separate from modeling,
material system — here implemented in Blood itself) were learned from
studying
[hell-house](https://github.com/nearbycoder/hell-house); story, map,
models, code and audio here are original, no assets reused.

## License

APACHENC-1.0 (Apache-2.0 + NO CLAUDE) — source-available, see
[LICENSE](LICENSE). Not OSI open source.
