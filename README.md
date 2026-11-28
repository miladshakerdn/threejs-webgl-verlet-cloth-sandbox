# Filament · Cloth Simulation v4 (Revamped Offline Lab & Studio)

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
