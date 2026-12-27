# Blackout Archive

[简体中文](README.zh-CN.md)

A first-person 3D horror game written in [Blood](https://blood-lang.org) and
drawn with WebGPU. Following [hell-house](https://github.com/nearbycoder/hell-house)'s
architecture, **virtually the entire game lives in Blood** and compiles to a
single freestanding wasm module with zero host imports:

- Maze, player movement & collision, monster BFS pathfinding & AI, battery, win/lose
- All procedural 3D modeling (shelves, desks & chairs, card catalogs, ladders, carts, radiators, wall clocks, notice boards, extinguishers, hanging lamps, floor tiles, ceiling beams & pipes)
- Reusable dynamic mesh `Part`s and an articulated monster (torso / jaw / glowing eyes / arms / legs), animated per frame via `M4` transforms with zero per-frame vertex rebuilding
- Camera `view_proj` matrix, nearest-12 point light selection, emergency-light flash pattern, smoothed torch flicker, and uniform packing
- HUD text and stereo PCM audio synthesis (drone, room air, flash-linked fluorescent hum, monster breathing, heartbeat, footsteps, paper rustle, battery click, alert sting, water drips, distant metal clangs)

There is no `models.js`. `docs/shaders/archive.wgsl` handles shading, and
`docs/host.js` is a thin browser shell that forwards input into wasm and hands
Blood's finished buffers straight to WebGPU and WebAudio. Zero asset files.

**Play online:** https://monikalnbo.github.io/blackout-archive/

![Archive corridor: shelves, file cabinet, battery and the thing](docs/screenshot.png)
(Needs a WebGPU-capable browser such as current Chrome / Edge.)

## Architecture (Layered in Blood, inspired by `hell-house`)

| Layer | File | Responsibility |
|---|---|---|
| **Foundation** | `src/math.blood` | `V3`, column-major `M4`, `view_proj`, `std.f32.*`, deterministic hashes, `soft_clip` |
| **Foundation** | `src/mesh.blood` | Procedural mesh builder (`box` / `cyl` / `lathe` / `ellipsoid` / `rod` / `disc` / `torus`) and `Part { first, count }` slicing |
| **Modeling** | `src/pieces.blood` | Furniture, props, and reusable dynamic item pieces (file cabinet / battery / exit door) |
| **Modeling** | `src/body.blood` | Articulated monster anatomy and per-frame pose evaluation (`monster_pose`) |
| **Modeling** | `src/furnish.blood` | Archive architecture, deterministic placement, lit-lamp collection, and corridor-aligned yaw |
| **Sim & Audio** | `src/world.blood` | Maze, collision, BFS monster AI, pickups, win/lose, and sound cue triggers |
| **Sim & Audio** | `src/audio.blood` | Blood stereo PCM synthesizer (ambient beds + 16-voice one-shot pool + soft limiter) |
| **Presentation** | `src/frame.blood` | Builds `uni`, `mats`, and `draws` per frame, selects nearest 12 point lights, computes emergency flash |
| **Host ABI** | `src/root.blood` | Wasm FFI surface (`ba_new` / `ba_mesh_len` / `ba_mesh` / `ba_step` / `ba_render` / `ba_read` / `ba_text` / `ba_audio` / `ba_map` / `ba_frame` / `ba_stats`) |
| **Thin Browser Shell** | `docs/shaders/archive.wgsl` + `docs/host.js` | Standalone WGSL shader and minimal WebGPU / input / DOM HUD / WebAudio PCM output shell |
| **Tests** | `tools/test.mjs` / `tools/model-test.mjs` | Headless gameplay autopilot and mesh/frame/HUD/PCM-audio verification |

## License

APACHENC-1.0 (Apache-2.0 + NO CLAUDE) — source-available, see [LICENSE](LICENSE).
