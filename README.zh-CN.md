# 停电档案馆 · Blackout Archive

[English](README.md)

一款用 [Blood](https://blood-lang.org) 编写、WebGPU 绘制的第一人称 3D
恐怖游戏。整个游戏——迷宫、玩家移动与碰撞、在书架间猎杀你的东西
（BFS 寻路）、手电电量、胜负判定——编译成一个不依赖宿主的 wasm 模块；
网页只负责喂输入、画画面：程序化建模的档案馆（书架、家具、道具、怪物）、闪烁的手电光锥、雾、胶片噪点，
以及合成音效（低鸣、心跳、脚步）。零素材文件。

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

## 架构

- `src/*.blood`——游戏本体。`world.blood` 管迷宫（ASCII 地图）、模拟与
  怪物 AI；`root.blood` 是 FFI 表面（`ba_new` / `ba_step` / `ba_frame` /
  `ba_map`）；`math.blood` 是 f32 小工具。Blood 工具链在
  `package.blood` 里钉为 0.0.24。
- `docs/models.js`——环境与道具建模。网格构建器提供盒体、圆柱、车削
  （lathe）、杆件、椭球、圆盘、圆环等原语；每件家具逐件建模（书架
  立柱/层板/檐口线脚/书与档案盒、办公桌椅、卡片目录柜、梯子、推车、
  暖气片、挂钟、公告栏、灭火器、吊灯、地板砖、天花板梁与管道），
  布置与建模分离、确定性生成；档案柜、电池、出口门与怪物为动态模型。
  材质（木纹/金属/纸/地砖/书布/灰泥）由着色器程序化生成，零贴图。
- `docs/host.js`——WebGPU 宿主：真实网格渲染器（WGSL 手电/雾/噪点/
  程序化材质着色器）、指针锁定输入、DOM HUD、WebAudio 合成音。帧与
  输入布局写在文件头注释里。
- `docs/blackout.wasm`——已提交进仓库，GitHub Pages 无需构建即可游玩；
  用 `./build.sh` 可重建（需要 Blood 0.0.24 与 LLD）。
- `tools/test.mjs`——无头玩法测试：在 Node 里实例化 wasm，读回迷宫，
  用 BFS 自动驾驶经真实输入面走到一份档案旁，断言移动、碰撞、怪物
  巡逻、拾取与重开。CI 从源码构建 wasm 并运行它。

技术路线与建模方法（原语网格、家具逐件建模、布置分离、材质系统）
受 [hell-house](https://github.com/nearbycoder/hell-house) 的 Blood +
WebGPU 做法启发并向其学习；本作剧情、地图、模型、代码与音频均为
原创，未使用其素材。

## 许可证

APACHENC-1.0（Apache-2.0 + NO CLAUDE）——source-available，见
[LICENSE](LICENSE)，非 OSI 开源。
