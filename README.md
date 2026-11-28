# Filament · Cloth Simulation v4 (Revamped Offline Lab & Studio)

`threejs` · `webgl` · `cloth-simulation` · `verlet-integration` · `pbd` · `glsl-shaders` · `texture-editor` · `wireframe` · `gltf-exporter` · `offline-first`

> [!IMPORTANT]
> **Disclaimer & Attribution:** I am **not** the original author of this simulation or 3D model, and I disclaim any responsibility for the underlying code or assets. This project was modified purely for fun and educational purposes—specifically for experimenting with unpacking/de-obfuscating bundled web code, adding offline lab tools, and modifying the 3D scene/model.
>
> **Original Creator:** [https://x.com/liyue_ai](https://x.com/liyue_ai)
> Should the original creator request its removal, this repository and its contents will be taken down promptly.

A 100% offline, modular, human-readable WebGL cloth and stocking physics sandbox built with **Three.js (`v0.174.0`)**, featuring a real-time **Lab Inspector**, centralized `PHYSICS_CONFIG`, **Shadow Controls**, **GLB Body Export**, **Spawnable Netted Garment Layers**, and an interactive **Texture & Wireframe Studio**.

![Cloth Simulation v4 Overview](docs/images/cloth-sim-v4-overview.png)

---

## Preview Gallery

| Lab Inspector & Physics Tuning | Scene Meshes & Shadow Controls | Texture & Wireframe Studio |
| :---: | :---: | :---: |
| ![Physics Tuning & Shadows](docs/images/lab-physics-shadows.png) | ![Scene Meshes & Export](docs/images/lab-scene-meshes.png) | ![Texture & Wireframe Studio](docs/images/studio-texture-wireframe.png) |

| Stocking Tear & Skin Shader Detail | Interactive Skirt Pinch & Layer Isolation |
| :---: | :---: |
| ![Stocking Tear & Skin Shader](docs/images/stocking-tear-detail.jpg) | ![Interactive Skirt Pinch](docs/images/skirt-pinch-interaction.jpg) |

---

## Key Features

### 1. 100% Offline & Modular Architecture
Zero external CDN or internet requests at runtime. All libraries, textures, audio samples, and modules load locally:
- `index.html` — Clean HTML entry point using `<script type="importmap">` mapped to `./libs/three.module.js`.
- `libs/` — Local Three.js `v0.174.0` (`three.module.js`, `three.core.js`, `GLTFExporter.js`, `GLTFLoader.js`, `BufferGeometryUtils.js`).
- `js/physics.js` — Refactored simulation engine, readable 2-space indented GLSL shaders, procedural mannequin/garment builders, and exported `PHYSICS_CONFIG`.
- `js/textiles.js` — Procedural canvas-generated weave, knit, tartan, and brushed wool texture maps.
- `js/audio.js` — Web Audio synthesizer & decoded `.wav` cloth/tear/contact sound effects.
- `js/lab-controls.js` — Collapsible **Lab Inspector** panel (Physics Tuning, Material/Shadows, `.glb` Export, Primitive Spawner, Scene Mesh Manager).
- `js/studio.js` — Collapsible **Texture & Wireframe Studio** panel for inspecting, painting, overlaying wireframes, and spawning custom netted garment layers.

### 2. Real-Time Physics Tuning (`PHYSICS_CONFIG`)
Live sliders in the **Lab Inspector** adjust exported constants in `js/physics.js` on the fly:
- **Gravity** (`gravity`)
- **Wind Strength** (`windStrength`)
- **Stiffness Iterations** (`stiffnessIterations`)
- **Structural Stiffness** (`structuralStiffness`)
- **Air Damping** (`damping`)
- **Pointer Pull Strength** (`pointerPullStrength`)

### 3. Shadow Activation & Deactivation
- **Skirt Shadow (`PleatedSkirt`)** — Real-time toggle controlling the `edgeTexture` hem contact shadow projected onto the legs and stockings.
- **Yarn Shadow (`Stockings`)** — Real-time toggle controlling offscreen `yarnShadows` depth/coverage shadow maps cast onto the leg skin.
- Synchronized **`Shadow: ON` / `Shadow: OFF`** buttons inside **Scene Meshes**.

### 4. Texture & Wireframe Studio (`js/studio.js`)
Click **`Edit`** on any row in **Scene Meshes** (or pick from **Target Mesh**) to inspect and modify:
- **Wireframe & Topology:** Per-mesh **Mesh Wireframe** toggle plus an animated **Wireframe Overlay (On Top)** with customizable color and opacity.
- **Material & Surface:** Switch `ShaderMaterial` → `MeshStandardMaterial` (**To Standard**), adjust tint color, opacity, roughness, metalness, and 2-sided rendering, or **Reset Selected Mesh**.
- **Texture Slot & 2D Paint Canvas:** Inspect `mat.map` / `uniform.*` textures, paint directly with brush color/size, apply **Checker / Stripes / Net / Clear** patterns, adjust **UV Repeat X / Y**, upload custom images, or save textures as `.PNG`.
- **Spawn Netted Garment Layers:** One-click **`+ L Net Sock`**, **`+ R Net Sock`**, and **`+ Thigh Net Layer`** buttons build leg-conforming `CanvasTexture` layers with live `yarnShadows` skin shadow casting.

### 5. Body Export & Test Primitives
- **Export `.GLB`** — Exports `MannequinBodyGroup` directly to `mannequin-body.glb` via local `GLTFExporter`.
- **Spawn Test Objects** — Spawns **Sphere** and **Box** primitives into the scene viewport (`y = 2.2`) for testing lighting, wireframes, and materials.

---

## Quick Start

Serve the directory over HTTP (required for ES Modules and `fetch()`):

```powershell
cd cloth-sim-v4-revamped
python -m http.server 8000
```

Then open **`http://localhost:8000`** in Chrome or Edge.

---

## 日本語での説明 (Japanese Guide)

> [!IMPORTANT]
> **免責事項・クレジット:** 私はこの元のシミュレーションコードおよび 3D モデルの作者ではなく、元のコードやアセットに関するいかなる責任も負いません。本リポジトリは、難読化・バンドルされた Web コードの解析・可読化や、3D モデル・オフライン実験ツールの改造を楽しむ目的のみで作成した実験用プロジェクトです。
>
> **原作者:** [https://x.com/liyue_ai](https://x.com/liyue_ai)
> 原作者様から削除のご要請があった場合は、本リポジトリから速やかに削除いたします。

### 概要
**Three.js (`v0.174.0`)** をベースにした、完全オフライン・モジュール構成の WebGL 布・ストッキング物理シミュレーション実験環境です。

### 主な機能
1. **完全オフライン & モジュール構成**
   - `index.html` の Import Map からローカルの `./libs/three.module.js`・`GLTFExporter.js` 等を読み込み、外部 CDN への通信なしで動作します。
   - `js/physics.js` は変数名・関数名・GLSL シェーダーを可読化し、物理定数を `PHYSICS_CONFIG` として先頭に集約しています。
2. **リアルタイム物理チューニング (`PHYSICS_CONFIG`)**
   - **Lab Inspector** パネルのスライダーから、重力 (`Gravity`)・風の強さ (`Wind Strength`)・拘束反復回数 (`Stiffness Iterations`)・構造剛性 (`Structural Stiffness`)・空気減衰 (`Air Damping`)・ドラッグ引張強度 (`Pointer Pull Strength`) をリアルタイムで調整できます。
3. **シャドウの有効化 / 無効化コントロール**
   - **Skirt Shadow (`PleatedSkirt`)**: 脚やストッキングに落ちるスカートの裾の接地影（`edgeTexture`）をリアルタイムでオン/オフできます。
   - **Yarn Shadow (`Stockings`)**: ストッキングの編み目・破れエッジから肌へ落ちる影（`yarnShadows`）をオン/オフできます。
4. **Texture & Wireframe Studio (`js/studio.js`)**
   - **Scene Meshes** の **`Edit`** ボタンから任意のメッシュを選択し、**Mesh Wireframe** や布の変形に追従する **Wireframe Overlay**（色・不透明度変更可）を表示できます。
   - `ShaderMaterial` / `MeshStandardMaterial` の切り替え、色・不透明度・粗さ・メタリック調整、テクスチャスロットの確認、**2D キャンバスへの直接ペイント**、**Checker / Stripes / Net / Clear** パターン生成、画像アップロード、`.PNG` 保存に対応しています。
   - **`+ L Net Sock` / `+ R Net Sock` / `+ Thigh Net Layer`** ボタンにより、脚に沿った編集可能なネット層（肌への影投影付き）をワンクリックで追加できます。
5. **`.GLB` モデル出力 & テストオブジェクト生成**
   - **`Export .GLB`** ボタンで現在のマネキン本体 (`MannequinBodyGroup`) を `mannequin-body.glb` としてダウンロードできます。
   - **`+ Sphere` / `+ Box`** ボタンでカメラ前方にテスト用プリミティブを追加できます。

### 起動方法 (Quick Start)

ES Modules と `fetch()` を使用するため、ローカル HTTP サーバー経由で起動してください:

```powershell
cd cloth-sim-v4-revamped
python -m http.server 8000
```

起動後、Chrome または Edge で **`http://localhost:8000`** を開いてください。

---

## Topics & Keywords

**Topics:** `threejs`, `webgl`, `cloth-simulation`, `verlet-integration`, `position-based-dynamics`, `pbd`, `glsl-shaders`, `physics-simulation`, `3d-graphics`, `wireframe`, `texture-painter`, `gltf-exporter`, `offline-first`, `vanilla-javascript`

**Keywords:** Three.js cloth simulation sandbox, Position-Based Dynamics skirt physics, Verlet integration WebGL, custom GLSL skin & knit shaders, interactive texture painter, real-time wireframe overlay, offline 3D physics lab, GLB mannequin exporter.
