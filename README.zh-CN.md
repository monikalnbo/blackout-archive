# 停电档案馆 · Blackout Archive

[English](README.md)

一款用 [Blood](https://blood-lang.org) 编写、WebGPU 绘制的第一人称 3D
恐怖游戏。参考 [hell-house](https://github.com/nearbycoder/hell-house) 的架构，
**整个游戏几乎全部在 Blood 中实现**并编译为一个零宿主依赖的 wasm 模块：

- 迷宫、玩家移动与碰撞、怪物 BFS 寻路与 AI、手电电量、胜负判定
- 全部程序化 3D 建模（书架、办公桌椅、卡片目录柜、梯子、推车、暖气片、挂钟、公告栏、灭火器、吊灯、地板砖、天花板梁与管道）
- 可复用动态网格 `Part` 与关节化怪物（躯干/下颌/发光眼/双臂/双腿，按 `M4` 矩阵逐帧驱动，零每帧重建顶点）
- 相机 `view_proj` 矩阵、12 盏最近点光源筛选、应急灯闪烁、手电平滑抖动、uniform 打包
- HUD 文案与立体声 PCM 音效合成（低频嗡鸣、空气底噪、荧光灯蜂鸣、怪物呼吸、心跳、脚步声、纸张翻动、电池咔嗒、警报、水滴与远处金属撞击）

网页端不再有 `models.js`——`docs/shaders/archive.wgsl` 负责着色，`docs/host.js` 只是一个最薄的浏览器壳，负责把键鼠输入喂给 wasm，再把 Blood 算好的缓冲直接交给 WebGPU 与 WebAudio 输出。零素材文件。

**在线玩：** https://monikalnbo.github.io/blackout-archive/

![档案馆走廊：书架、档案柜、电池与它](docs/screenshot.png)
（需要支持 WebGPU 的浏览器，如最新版 Chrome / Edge）

## 剧情

凌晨两点，地下档案馆断电。你是夜班管理员，要找回散落在书架区的五份
档案，带回出口。书架之间有什么东西在走。它听得见跑步声，也看得见
手电光——光闪得越厉害，它离你越近。

## 操作

| 按键 | 动作 |
|---|---|
| W A S D / 方向键 | 移动 |
| 鼠标 | 环视（点击锁定） |
| Shift | 跑（有声，会引来它） |
| F | 开关手电 |
| R | 重新开始 |

走过发光的琥珀色抽屉即拾取档案，绿色电池补充手电。集齐五份后到
绿色出口标志处逃离。被它碰到，本局结束。

## 架构（Blood 分层，对标 `hell-house`）

| 层 | 文件 | 职责 |
|---|---|---|
| **基础层** | `src/math.blood` | `V3`、`M4` 列主序矩阵、`view_proj`、`std.f32.*`、确定性哈希、`soft_clip` |
| **基础层** | `src/mesh.blood` | 程序化网格构建器（`box` / `cyl` / `lathe` / `ellipsoid` / `rod` / `disc` / `torus`）与 `Part { first, count }` 切分 |
| **建模层** | `src/pieces.blood` | 全部家具、道具与可复用动态物件（档案柜 / 电池 / 出口门）的局部建模 |
| **建模层** | `src/body.blood` | 怪物的关节解剖结构与逐帧姿态求值（`monster_pose`） |
| **建模层** | `src/furnish.blood` | 档案馆架构、确定性布置、灯具点光源采集与固定走廊朝向计算 |
| **模拟与音频层** | `src/world.blood` | 迷宫、玩家移动碰撞、怪物 BFS 寻路、拾取、胜负判定与音效事件触发 |
| **模拟与音频层** | `src/audio.blood` | Blood 内置立体声 PCM 合成器（连续环境床 + 16 声部一次性音效池 + 软限幅） |
| **表现层** | `src/frame.blood` | 每帧生成 `uni`、`mats`、`draws`，筛选最近 12 盏点光源并计算应急灯闪断 |
| **宿主边界层** | `src/root.blood` | 导出的 wasm FFI 接口（`ba_new` / `ba_mesh_len` / `ba_mesh` / `ba_step` / `ba_render` / `ba_read` / `ba_text` / `ba_audio` / `ba_map` / `ba_frame` / `ba_stats`） |
| **浏览器薄壳** | `docs/shaders/archive.wgsl` + `docs/host.js` | 独立 WGSL 着色器与极薄 WebGPU / 键鼠 / DOM HUD / WebAudio PCM 输出壳 |
| **测试** | `tools/test.mjs` / `tools/model-test.mjs` | 无头玩法测试（BFS 自动驾驶）与建模/帧列表/HUD/PCM 音频测试 |

## 许可证

APACHENC-1.0（Apache-2.0 + NO CLAUDE）——source-available，见
[LICENSE](LICENSE)，非 OSI 开源。
