import * as THREE from "three";
import { GLTFExporter } from "../libs/GLTFExporter.js";
import { initStudio } from "./studio.js";

/**
 * Interactive Lab Control Panel for inspecting and modifying the 3D scene and
 * live cloth simulation parameters in real time.
 *
 * Provides:
 *  - Live Physics Tuning Sliders bound directly to `PHYSICS_CONFIG`
 *    (Gravity, Wind Strength, Solver Iterations, Stiffness, Air Damping, Pull Strength)
 *  - Body Model Switcher (Load ReVAmped_v5.glb, Upload Custom .GLB, Reset, Export .GLB)
 *  - No-Texture Mode (strips/bypasses procedural & image textures to inspect raw geometry)
 *  - Wireframe Mode toggle across all scene meshes
 *  - Scene Object Manager (list all THREE.Mesh objects, toggle visibility, delete, spawn primitives)
 */
export function initLabControls({
  scene,
  bodyGroup = null,
  physicsConfig = null,
  onPhysicsChange = null,
  onBodyModelChange = null,
  shadowControls = null,
  layerSpawner = null,
  onTextureEdited = null,
}) {
  const state = {
    noTexture: false,
    wireframe: false,
    spawnCount: 0,
  };

  // Snapshot initial PHYSICS_CONFIG defaults so the user can reset at any time
  const defaultPhysics = physicsConfig ? { ...physicsConfig } : null;

  // Define slider bindings mapped directly to PHYSICS_CONFIG keys
  const sliderSpecs = physicsConfig
    ? [
        {
          key: "gravity",
          label: "Gravity",
          min: -20,
          max: 2,
          step: 0.1,
          decimals: 2,
        },
        {
          key: "windStrength",
          label: "Wind Strength",
          min: 0,
          max: 3,
          step: 0.05,
          decimals: 2,
        },
        {
          key: "stiffnessIterations",
          label: "Stiffness Iterations",
          min: 1,
          max: 10,
          step: 1,
          decimals: 0,
        },
        {
          key: "structuralStiffness",
          label: "Structural Stiffness",
          min: 0.1,
          max: 2.0,
          step: 0.05,
          decimals: 2,
        },
        {
          key: "damping",
          label: "Air Damping",
          min: 0.2,
          max: 12.0,
          step: 0.1,
          decimals: 2,
        },
        {
          key: "pointerPullStrength",
          label: "Pointer Pull Strength",
          min: 0.2,
          max: 2.5,
          step: 0.05,
          decimals: 2,
        },
      ]
    : [];

  // Build panel DOM inside #stage (or document.body fallback)
  const host = document.querySelector("#stage") || document.body;
  const panel = document.createElement("aside");
  panel.id = "labPanel";
  panel.className = "lab-panel";
  panel.setAttribute("aria-label", "Lab Controls");

  const physicsSectionHtml = sliderSpecs.length
    ? `
      <div class="lab-section">
        <div class="lab-section-header">
          <span class="lab-section-title">Physics Tuning</span>
          <button type="button" id="labResetPhysics" class="lab-mini-btn" title="Reset Physics Defaults">↺</button>
        </div>
        <div class="lab-slider-group">
          ${sliderSpecs
            .map(
              (spec) => `
            <label class="lab-slider-row">
              <div class="lab-slider-meta">
                <span>${spec.label}</span>
                <span class="lab-slider-val" id="labVal-${spec.key}">${Number(
                  physicsConfig[spec.key],
                ).toFixed(spec.decimals)}</span>
              </div>
              <input
                type="range"
                class="lab-slider"
                id="labSlider-${spec.key}"
                min="${spec.min}"
                max="${spec.max}"
                step="${spec.step}"
                value="${physicsConfig[spec.key]}"
              />
            </label>
          `,
            )
            .join("")}
        </div>
      </div>
    `
    : "";

  panel.innerHTML = `
    <div class="lab-header">
      <span class="lab-title">LAB INSPECTOR</span>
      <button type="button" id="labCollapseBtn" class="lab-collapse-btn" aria-expanded="true" title="Collapse/Expand Lab Panel">▾</button>
    </div>
    <div id="labBody" class="lab-body">
      ${physicsSectionHtml}

      <div class="lab-section">
        <div class="lab-section-title">Material, Shading &amp; Shadows</div>
        <label class="lab-toggle">
          <input type="checkbox" id="labNoTexture">
          <span>No-Texture Mode (Plain Mesh)</span>
        </label>
        <label class="lab-toggle">
          <input type="checkbox" id="labWireframe">
          <span>Wireframe Mode</span>
        </label>
        ${
          shadowControls
            ? `
        <label class="lab-toggle">
          <input type="checkbox" id="labSkirtShadow" ${shadowControls.skirtShadow ? "checked" : ""}>
          <span>Skirt Shadow (PleatedSkirt)</span>
        </label>
        <label class="lab-toggle">
          <input type="checkbox" id="labYarnShadow" ${shadowControls.yarnShadow ? "checked" : ""}>
          <span>Yarn Shadow (Stockings)</span>
        </label>
        `
            : ""
        }
      </div>

      <div class="lab-section">
        <div class="lab-section-title">Body Model Export</div>
        <div class="lab-btn-col">
          <button type="button" id="labExportBody" class="lab-btn">Export .GLB</button>
        </div>
        <div id="labBodyStatus" class="lab-status-msg"></div>
      </div>

      <div class="lab-section">
        <div class="lab-section-title">Spawn Test Objects</div>
        <div class="lab-btn-row">
          <button type="button" id="labSpawnSphere" class="lab-btn">+ Sphere</button>
          <button type="button" id="labSpawnBox" class="lab-btn">+ Box</button>
        </div>
      </div>

      <div class="lab-section">
        <div class="lab-section-header">
          <span class="lab-section-title">Scene Meshes (<span id="labMeshCount">0</span>)</span>
          <button type="button" id="labRefreshBtn" class="lab-mini-btn" title="Refresh Scene List">↻</button>
        </div>
        <ul id="labObjectList" class="lab-object-list"></ul>
      </div>
    </div>
  `;

  host.appendChild(panel);

  const collapseBtn = panel.querySelector("#labCollapseBtn");
  const labBody = panel.querySelector("#labBody");
  const noTextureInput = panel.querySelector("#labNoTexture");
  const wireframeInput = panel.querySelector("#labWireframe");
  const spawnSphereBtn = panel.querySelector("#labSpawnSphere");
  const spawnBoxBtn = panel.querySelector("#labSpawnBox");
  const refreshBtn = panel.querySelector("#labRefreshBtn");
  const objectListEl = panel.querySelector("#labObjectList");
  const meshCountEl = panel.querySelector("#labMeshCount");
  const resetPhysicsBtn = panel.querySelector("#labResetPhysics");
  const skirtShadowInput = panel.querySelector("#labSkirtShadow");
  const yarnShadowInput = panel.querySelector("#labYarnShadow");
  const exportBodyBtn = panel.querySelector("#labExportBody");

  if (shadowControls && skirtShadowInput) {
    skirtShadowInput.addEventListener("change", () => {
      shadowControls.setSkirtShadow(skirtShadowInput.checked);
      refreshObjectList();
    });
  }

  if (shadowControls && yarnShadowInput) {
    yarnShadowInput.addEventListener("change", () => {
      shadowControls.setYarnShadow(yarnShadowInput.checked);
      refreshObjectList();
    });
  }
  const bodyStatusEl = panel.querySelector("#labBodyStatus");

  // --- Body Model Export (GLTFExporter) ---
  const gltfExporter = new GLTFExporter();
  const targetBodyParent =
    bodyGroup || scene.getObjectByName("MannequinBodyGroup") || scene;

  function setBodyStatus(msg) {
    if (bodyStatusEl) bodyStatusEl.textContent = msg;
  }

  if (exportBodyBtn) {
    exportBodyBtn.addEventListener("click", () => {
      setBodyStatus("Exporting mannequin-body.glb...");
      gltfExporter.parse(
        targetBodyParent,
        (result) => {
          const blob =
            result instanceof ArrayBuffer
              ? new Blob([result], { type: "model/gltf-binary" })
              : new Blob([JSON.stringify(result, null, 2)], {
                  type: "application/json",
                });
          const link = document.createElement("a");
          link.href = URL.createObjectURL(blob);
          link.download = "mannequin-body.glb";
          link.click();
          setTimeout(() => URL.revokeObjectURL(link.href), 2000);
          setBodyStatus("Exported mannequin-body.glb.");
        },
        (err) => {
          console.error("GLTFExporter error:", err);
          setBodyStatus("Export failed (see console).");
        },
        { binary: true },
      );
    });
  }

  // Bind each live physics range slider directly to PHYSICS_CONFIG
  if (physicsConfig) {
    for (const spec of sliderSpecs) {
      const sliderEl = panel.querySelector(`#labSlider-${spec.key}`);
      const valueEl = panel.querySelector(`#labVal-${spec.key}`);
      if (!sliderEl || !valueEl) continue;

      sliderEl.addEventListener("input", () => {
        const numericValue =
          spec.decimals === 0
            ? parseInt(sliderEl.value, 10)
            : parseFloat(sliderEl.value);
        physicsConfig[spec.key] = numericValue;
        valueEl.textContent = numericValue.toFixed(spec.decimals);
        if (onPhysicsChange) onPhysicsChange(spec.key, numericValue);
      });
    }

    if (resetPhysicsBtn && defaultPhysics) {
      resetPhysicsBtn.addEventListener("click", () => {
        Object.assign(physicsConfig, defaultPhysics);
        for (const spec of sliderSpecs) {
          const sliderEl = panel.querySelector(`#labSlider-${spec.key}`);
          const valueEl = panel.querySelector(`#labVal-${spec.key}`);
          if (sliderEl) sliderEl.value = String(physicsConfig[spec.key]);
          if (valueEl) {
            valueEl.textContent = Number(physicsConfig[spec.key]).toFixed(
              spec.decimals,
            );
          }
        }
        if (onPhysicsChange) onPhysicsChange("reset", physicsConfig);
      });
    }
  }

  // Collapse / Expand panel
  collapseBtn.addEventListener("click", () => {
    const expanded = collapseBtn.getAttribute("aria-expanded") === "true";
    collapseBtn.setAttribute("aria-expanded", String(!expanded));
    collapseBtn.textContent = expanded ? "▸" : "▾";
    labBody.hidden = expanded;
    panel.classList.toggle("collapsed", expanded);
  });

  // Helper: collect all THREE.Mesh instances currently in the scene graph
  function getSceneMeshes() {
    const meshes = [];
    scene.traverse((obj) => {
      if (obj.isMesh && !obj.userData._isStudioOverlay) meshes.push(obj);
    });
    return meshes;
  }

  // Apply or restore No-Texture Mode on a single mesh
  function applyNoTextureToMesh(mesh, enabled) {
    const currentMat = mesh.material;
    if (!currentMat) return;

    if (enabled) {
      // Case 1: Custom ShaderMaterial (cloth stockings, skirt, skin, yoke)
      if (currentMat.isShaderMaterial && !mesh.userData._labOrigMat) {
        mesh.userData._labOrigMat = currentMat;
        const isClothOrSkirt =
          /stocking|cloth|skirt|pleat|hem|waist|yoke/i.test(mesh.name || "");
        const plainMat = new THREE.MeshStandardMaterial({
          color: isClothOrSkirt ? 0x9fb3bd : 0x6b747a,
          roughness: 0.72,
          metalness: 0.05,
          side: currentMat.side ?? THREE.FrontSide,
          transparent: Boolean(currentMat.transparent),
          opacity: currentMat.transparent ? 0.85 : 1.0,
          wireframe: state.wireframe,
        });
        mesh.material = plainMat;
        return;
      }

      // Case 2: Standard / Physical / Basic material with texture maps
      const mats = Array.isArray(currentMat) ? currentMat : [currentMat];
      for (const mat of mats) {
        if (!mat.userData._labOrigMaps) {
          mat.userData._labOrigMaps = {
            map: mat.map ?? null,
            normalMap: mat.normalMap ?? null,
            roughnessMap: mat.roughnessMap ?? null,
            aoMap: mat.aoMap ?? null,
            bumpMap: mat.bumpMap ?? null,
            alphaMap: mat.alphaMap ?? null,
          };
          mat.map = null;
          mat.normalMap = null;
          mat.roughnessMap = null;
          mat.aoMap = null;
          mat.bumpMap = null;
          mat.alphaMap = null;
          mat.needsUpdate = true;
        }
      }
    } else {
      // Restore original ShaderMaterial if swapped
      if (mesh.userData._labOrigMat) {
        const tempMat = mesh.material;
        mesh.material = mesh.userData._labOrigMat;
        delete mesh.userData._labOrigMat;
        if (tempMat && tempMat.dispose) tempMat.dispose();
      }

      // Restore original texture maps on standard materials
      const mats = Array.isArray(mesh.material)
        ? mesh.material
        : [mesh.material];
      for (const mat of mats) {
        if (mat && mat.userData._labOrigMaps) {
          Object.assign(mat, mat.userData._labOrigMaps);
          delete mat.userData._labOrigMaps;
          mat.needsUpdate = true;
        }
      }
    }
  }

  // Apply wireframe state to a single mesh
  function applyWireframeToMesh(mesh, enabled) {
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const mat of mats) {
      if (mat && "wireframe" in mat) {
        mat.wireframe = enabled;
      }
    }
  }

  function applyAllMaterialStates() {
    for (const mesh of getSceneMeshes()) {
      applyNoTextureToMesh(mesh, state.noTexture);
      applyWireframeToMesh(mesh, state.wireframe);
    }
  }

  noTextureInput.addEventListener("change", () => {
    state.noTexture = noTextureInput.checked;
    applyAllMaterialStates();
  });

  wireframeInput.addEventListener("change", () => {
    state.wireframe = wireframeInput.checked;
    applyAllMaterialStates();
  });

  // Build/refresh Scene Object Manager list
  function refreshObjectList() {
    const meshes = getSceneMeshes();
    meshCountEl.textContent = String(meshes.length);
    objectListEl.innerHTML = "";

    meshes.forEach((mesh, index) => {
      const li = document.createElement("li");
      li.className = "lab-object-item";

      const label = document.createElement("label");
      label.className = "lab-object-label";

      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = mesh.visible;
      cb.addEventListener("change", () => {
        mesh.visible = cb.checked;
      });

      const nameSpan = document.createElement("span");
      nameSpan.className = "lab-object-name";
      const displayName =
        mesh.name || `${mesh.geometry?.type || "Mesh"} #${index + 1}`;
      nameSpan.textContent = displayName;
      nameSpan.title = `${displayName} (uuid: ${mesh.uuid.slice(0, 8)})`;

      label.appendChild(cb);
      label.appendChild(nameSpan);

      li.appendChild(label);

      // Per-mesh shadow status & active/de-active toggle
      if (
        shadowControls &&
        (mesh.name === "PleatedSkirt" || /StockingCloth/i.test(mesh.name || ""))
      ) {
        const isSkirt = mesh.name === "PleatedSkirt";
        const shadowBtn = document.createElement("button");
        shadowBtn.type = "button";
        const isActive = isSkirt
          ? shadowControls.skirtShadow
          : shadowControls.yarnShadow;
        shadowBtn.className = `lab-shadow-btn ${isActive ? "is-on" : ""}`;
        shadowBtn.textContent = isActive ? "Shadow: ON" : "Shadow: OFF";
        shadowBtn.title = isSkirt
          ? "Activate/Deactivate PleatedSkirt contact shadow on legs"
          : "Activate/Deactivate stocking yarn shadow";
        shadowBtn.addEventListener("click", () => {
          if (isSkirt) {
            const next = !shadowControls.skirtShadow;
            shadowControls.setSkirtShadow(next);
            if (skirtShadowInput) skirtShadowInput.checked = next;
          } else {
            const next = !shadowControls.yarnShadow;
            shadowControls.setYarnShadow(next);
            if (yarnShadowInput) yarnShadowInput.checked = next;
          }
          refreshObjectList();
        });
        li.appendChild(shadowBtn);
      }

      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "lab-edit-btn";
      editBtn.textContent = "Edit";
      editBtn.title = `Open ${displayName} in Texture & Wireframe Studio`;
      editBtn.addEventListener("click", () => {
        studio.openForMesh(mesh);
      });
      li.appendChild(editBtn);

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "lab-del-btn";
      delBtn.textContent = "Delete";
      delBtn.title = `Remove ${displayName} from scene`;
      delBtn.addEventListener("click", () => {
        if (mesh.parent) {
          mesh.parent.remove(mesh);
        } else {
          scene.remove(mesh);
        }
        refreshObjectList();
        studio.refreshMeshList();
      });

      li.appendChild(delBtn);
      objectListEl.appendChild(li);
    });
  }

  // Spawn test primitive helper
  function spawnTestObject(type) {
    state.spawnCount += 1;
    const offset = ((state.spawnCount % 5) - 2) * 0.14;
    let geometry, color, name, pos;

    if (type === "sphere") {
      geometry = new THREE.SphereGeometry(0.18, 24, 18);
      color = 0x38bdf8;
      name = `Test Sphere #${state.spawnCount}`;
      pos = new THREE.Vector3(0.45 + offset * 0.4, 2.2 + offset * 0.5, 0.55);
    } else {
      geometry = new THREE.BoxGeometry(0.26, 0.26, 0.26);
      color = 0xf59e0b;
      name = `Test Box #${state.spawnCount}`;
      pos = new THREE.Vector3(-0.45 + offset * 0.4, 2.2 + offset * 0.5, 0.55);
    }

    const material = new THREE.MeshStandardMaterial({
      color,
      emissive: color,
      emissiveIntensity: 0.25,
      roughness: 0.45,
      metalness: 0.1,
      wireframe: state.wireframe,
    });

    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = name;
    mesh.position.copy(pos);
    scene.add(mesh);

    if (state.noTexture) applyNoTextureToMesh(mesh, true);
    refreshObjectList();
    studio.refreshMeshList();
  }

  spawnSphereBtn.addEventListener("click", () => spawnTestObject("sphere"));
  spawnBoxBtn.addEventListener("click", () => spawnTestObject("box"));
  refreshBtn.addEventListener("click", () => {
    refreshObjectList();
    studio.refreshMeshList();
  });

  // Initialize interactive Texture & Wireframe Studio on the right edge
  const studio = initStudio({
    scene,
    onMeshListChange: refreshObjectList,
    layerSpawner,
    onTextureEdited,
  });

  // Initial population
  refreshObjectList();

  return {
    refreshObjectList,
    applyAllMaterialStates,
    studio,
  };
}
