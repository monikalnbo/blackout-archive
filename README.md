# Blackout Archive · 停电档案馆

[中文说明](README.zh-CN.md)

A first-person 3D horror game written in [Blood](https://blood-lang.org),
drawn with WebGPU. The whole game — maze, player movement and collision,
the thing that hunts you (BFS pathfinding over the stacks), flashlight
battery, win/lose — compiles to one freestanding wasm module that imports
nothing from the host. The page only feeds it input and draws its frame:
instanced boxes, a flickering flashlight cone, fog, film grain, and
synthesized audio (drone, heartbeat, footsteps). No assets.

**Play:** https://monikalnbo.github.io/blackout-archive/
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
- `docs/host.js` — WebGPU host: instanced-cube renderer with a WGSL
  flashlight/fog/grain shader, pointer-lock input, DOM HUD, WebAudio
  synthesis. Frame/input layouts are documented at the top of the file.
- `docs/blackout.wasm` — checked in so GitHub Pages serves the game
  without a build step. Rebuild with `./build.sh` (needs Blood 0.0.24
  and LLD).
- `tools/test.mjs` — headless gameplay test: instantiates the wasm in
  Node, reads the maze back, and autopilots (BFS + steering through the
  real input surface) to a file, asserting movement, collision, monster
  patrol, pickup and restart. CI builds the wasm from source and runs it.

Inspired by the Blood + WebGPU route of
[hell-house](https://github.com/nearbycoder/hell-house); story, map, code
and audio here are original.

## License

APACHENC-1.0 (Apache-2.0 + NO CLAUDE) — source-available, see
[LICENSE](LICENSE). Not OSI open source.
