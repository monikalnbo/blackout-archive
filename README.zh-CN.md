# 停电档案馆 · Blackout Archive

[English](README.md)

一款用 [Blood](https://blood-lang.org) 编写、WebGPU 绘制的第一人称 3D
恐怖游戏。除了最薄的一层宿主壳，全部逻辑都在 Blood 里，编译成一个不依赖
宿主的 wasm 模块：迷宫、玩家移动与碰撞、在书架间猎杀你的东西（BFS 寻路）、
手电电量与闪烁、胜负判定——以及档案馆的程序化建模（书架、家具、道具、
怪物）、布置、动画、相机/模型/阴影矩阵、点光源筛选，和全部音频合成
（低鸣、房间空气声、日光灯嗡鸣、水滴、远处金属声、脚步、手电开关声、
纸张声、它的呼吸、心跳），以 PCM 形式交给宿主播放。网页只负责喂输入、
一次性上传网格，并用独立的 WGSL 文件渲染三个 pass：手电阴影深度、
HDR 场景（半球环境光、宽光锥+溢光且光束带阴影的闪烁手电、亮着的
吊灯/台灯真点光源、发光的档案/电池/出口、应急灯闪光、雾）、后期
（bloom、曝光、gamma、暗角、胶片噪点）。零素材文件。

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

- `src/*.blood`——游戏本体及其中一切。`world.blood` 管迷宫（ASCII 地图）、
  模拟与怪物 AI；每个部件的建模、布置与动画（书架立柱/层板/檐口线脚/
  书与档案盒、办公桌椅、卡片目录柜、梯子、推车、暖气片、挂钟、公告栏、
  灭火器、吊灯、地板砖、天花板梁与管道；档案柜、电池、出口门与怪物为
  动画的动态部件）也都在 Blood 里，相机/模型/阴影矩阵、12 盏点光源的
  筛选、手电闪烁、HUD 消息码与 PCM 音频合成同样如此。`root.blood` 是
  FFI 表面：`ba_new`、`ba_mesh_len` / `ba_mesh`（全部顶点，每顶点
  11 个 float，一次性拷出）、`ba_step`（输入进、draw 数出）、`ba_read`
  （globals / 模型矩阵 / draws / 灯光 / 音频事件）、`ba_pcm_len` /
  `ba_pcm`，外加供测试用的 `ba_frame` / `ba_map`。`math.blood` 是 f32
  小工具。Blood 工具链在 `package.blood` 里钉为 0.0.24。材质（木纹/
  金属/纸/地砖/书布/灰泥）由着色器程序化生成，零贴图。
- `docs/host.js`——最薄壳：WebGPU 初始化、fetch WGSL 文件、一次性上传
  网格、每帧 step 后读回小缓冲（globals、灯光、矩阵、draws、事件）、
  渲染各 pass、指针锁定输入、DOM HUD、播放 Blood 合成的 PCM 循环与
  事件。JS 里不建模、不算矩阵、不选灯、不合成波形。API 布局写在文件头
  注释里。
- `docs/shaders/`——`shadow.wgsl`（1024 手电阴影深度）、`scene.wgsl`
  （HDR 光照渲染到 rgba16float，手电光束 PCF 阴影）、`post.wgsl`
  （bloom、曝光、gamma、暗角、噪点）。
- `docs/blackout.wasm`——已提交进仓库，GitHub Pages 无需构建即可游玩；
  用 `./build.sh` 可重建（需要 Blood 0.0.24 与 LLD）。
- `tools/test.mjs`——无头玩法测试：在 Node 里实例化 wasm，检查
  mesh/step/read/PCM，读回迷宫，用 BFS 自动驾驶经真实输入面走到一份
  档案旁，断言移动、碰撞、怪物巡逻、拾取/重开事件。
  `tools/model-test.mjs` 校验网格数据本身（顶点数、材质覆盖、坐标有限、
  draw 范围、矩阵有限）。CI 从源码构建 wasm 并运行两者。

技术路线与建模方法（原语网格、家具逐件建模、布置分离、材质系统；
本作中这些都在 Blood 里实现）受
[hell-house](https://github.com/nearbycoder/hell-house) 的 Blood +
WebGPU 做法启发并向其学习；本作剧情、地图、模型、代码与音频均为
原创，未使用其素材。

## 许可证

APACHENC-1.0（Apache-2.0 + NO CLAUDE）——source-available，见
[LICENSE](LICENSE)，非 OSI 开源。
