# Blackout Archive · 停电档案馆

[中文说明](README.zh-CN.md)

A first-person 3D horror game written in [Blood](https://blood-lang.org),
drawn with WebGPU. The whole game — maze, player movement and collision,
the thing that hunts you (BFS pathfinding over the stacks), flashlight
battery, win/lose — compiles to one freestanding wasm module that imports
nothing from the host. The page only feeds it input and draws its frame:
a procedurally modeled archive (shelves, furniture, props, the thing),
layered lighting (hemisphere ambient, a wide flickering flashlight cone
with spill, real point lights for the lit ceiling/desk lamps, glowing
pickups and exit, emergency-light flash bursts), fog, film grain, and
synthesized audio (drone, room air, fluorescent hum, drips, distant
clangs, footsteps, torch clicks, paper rustle, the thing's breathing,
heartbeat). No assets.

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

- `src/*.blood` — the game. `world.blood` owns the maze (ASCII map),
  simulation and monster AI; `root.blood` is the FFI surface
  (`ba_new` / `ba_step` / `ba_frame` / `ba_map`); `math.blood` is small
  f32 helpers. Blood toolchain pinned to 0.0.24 in `package.blood`.
- `docs/models.js` — environment and prop modeling. A mesh builder with
  box / cylinder / lathe / rod / ellipsoid / disc / torus primitives;
  every piece modeled part by part (shelf uprights, boards, cornice
  moulding, books and archive boxes; desk and chair, card catalog,
  ladder, cart, radiator, wall clock, notice board, extinguisher,
  hanging lamps, floor tiles, ceiling beams and pipes), furnishing kept
  separate from modeling and deterministic; file cabinets, batteries,
  the exit door and the monster are dynamic models. Materials (wood
  grain, metal, paper, tile, book cloth, plaster) are procedural in the
  shader — no textures.
- `docs/host.js` — WebGPU host: real-mesh renderer with a WGSL
  flashlight/fog/grain/procedural-material shader, pointer-lock input,
  DOM HUD, WebAudio synthesis. Frame/input layouts are documented at
  the top of the file.
- `docs/blackout.wasm` — checked in so GitHub Pages serves the game
  without a build step. Rebuild with `./build.sh` (needs Blood 0.0.24
  and LLD).
- `tools/test.mjs` — headless gameplay test: instantiates the wasm in
  Node, reads the maze back, and autopilots (BFS + steering through the
  real input surface) to a file, asserting movement, collision, monster
  patrol, pickup and restart. CI builds the wasm from source and runs it.

The Blood + WebGPU route and the modeling approach (primitive meshes,
furniture modeled piece by piece, furnishing separate from modeling,
material system) were learned from studying
[hell-house](https://github.com/nearbycoder/hell-house); story, map,
models, code and audio here are original, no assets reused.

## License

APACHENC-1.0 (Apache-2.0 + NO CLAUDE) — source-available, see
[LICENSE](LICENSE). Not OSI open source.
