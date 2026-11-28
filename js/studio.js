import * as THREE from "three";

/**
 * Interactive Texture & Wireframe Studio (`studio.js`)
 *
 * Allows real-time inspection and modification of any mesh in the scene:
 *  - Per-mesh Wireframe toggle & animated Wireframe Overlay (color + opacity)
 *  - Material properties (Base Color, Opacity, Roughness, Metalness, DoubleSide)
 *  - Texture Slot Inspector (supports both MeshStandardMaterial maps & ShaderMaterial sampler2D uniforms)
 *  - Built-in 2D Texture Canvas Painter (draw directly on textures, generate Checker/Stripes, Clear)
 *  - Upload custom PNG/JPG texture or Download active texture as PNG
 *  - UV Repeat X/Y & Offset X/Y controls + 1-click Reset Material
 */
export function initStudio({
  scene,
  onMeshListChange = null,
  layerSpawner = null,
  onTextureEdited = null,
}) {
  const host = document.querySelector("#stage") || document.body;
  const panel = document.createElement("aside");
  panel.id = "studioPanel";
  panel.className = "studio-panel collapsed";
  panel.setAttribute("aria-label", "Texture & Wireframe Studio");

  panel.innerHTML = `
    <div class="lab-header">
      <span class="lab-title">TEXTURE &amp; WIREFRAME STUDIO</span>
      <button type="button" id="studioCollapseBtn" class="lab-collapse-btn" aria-expanded="false" title="Open/Close Studio">▸</button>
    </div>
    <div id="studioBody" class="studio-body" hidden>
      <div class="lab-section">
        <div class="lab-section-header">
          <span class="lab-section-title">Target Mesh</span>
          <button type="button" id="studioRefreshMeshes" class="lab-mini-btn" title="Refresh Mesh List">↻</button>
        </div>
        <select id="studioMeshSelect" class="studio-select"></select>
        ${
          layerSpawner
            ? `
        <div class="lab-btn-row" style="margin-top:4px;">
          <button type="button" id="studioAddLeftSock" class="lab-btn">+ L Net Sock</button>
          <button type="button" id="studioAddRightSock" class="lab-btn">+ R Net Sock</button>
        </div>
        <div class="lab-btn-row">
          <button type="button" id="studioAddThighNet" class="lab-btn">+ Thigh Net Layer</button>
        </div>
        `
            : ""
        }
      </div>

      <div class="lab-section">
        <div class="lab-section-title">Wireframe &amp; Topology</div>
        <label class="lab-toggle">
          <input type="checkbox" id="studioWireframe">
          <span>Mesh Wireframe</span>
        </label>
        <label class="lab-toggle">
          <input type="checkbox" id="studioWireOverlay">
          <span>Wireframe Overlay (On Top)</span>
        </label>
        <div class="studio-row">
          <span>Overlay Color</span>
          <input type="color" id="studioOverlayColor" class="studio-color" value="#38bdf8">
          <span id="studioOverlayOpVal" class="lab-slider-val">0.45</span>
        </div>
        <input type="range" id="studioOverlayOpacity" class="lab-slider" min="0.05" max="1" step="0.05" value="0.45">
      </div>

      <div class="lab-section">
        <div class="lab-section-title">Material &amp; Surface</div>
        <div class="studio-row">
          <span>Mode</span>
          <span id="studioMatType" class="studio-badge">Shader</span>
          <button type="button" id="studioConvertStd" class="lab-mini-btn studio-wide-btn" title="Convert ShaderMaterial to Editable StandardMaterial">To Standard</button>
        </div>
        <div class="studio-row">
          <span>Tint / Color</span>
          <input type="color" id="studioBaseColor" class="studio-color" value="#ffffff">
          <label class="studio-inline-check">
            <input type="checkbox" id="studioDoubleSide">
            <span>2-Side</span>
          </label>
        </div>
        <label class="lab-slider-row">
          <div class="lab-slider-meta">
            <span>Opacity</span>
            <span class="lab-slider-val" id="studioOpacityVal">1.00</span>
          </div>
          <input type="range" id="studioOpacity" class="lab-slider" min="0.05" max="1" step="0.05" value="1">
        </label>
        <label class="lab-slider-row">
          <div class="lab-slider-meta">
            <span>Roughness</span>
            <span class="lab-slider-val" id="studioRoughVal">0.70</span>
          </div>
          <input type="range" id="studioRoughness" class="lab-slider" min="0" max="1" step="0.05" value="0.7">
        </label>
        <label class="lab-slider-row">
          <div class="lab-slider-meta">
            <span>Metalness</span>
            <span class="lab-slider-val" id="studioMetalVal">0.05</span>
          </div>
          <input type="range" id="studioMetalness" class="lab-slider" min="0" max="1" step="0.05" value="0.05">
        </label>
      </div>

      <div class="lab-section">
        <div class="lab-section-title">Texture Slot &amp; Paint Canvas</div>
        <select id="studioTexSlot" class="studio-select"></select>
        <div class="studio-canvas-wrap">
          <canvas id="studioTexCanvas" width="160" height="160" title="Click and drag to paint directly onto the active texture"></canvas>
        </div>
        <div class="studio-row">
          <span>Brush</span>
          <input type="color" id="studioBrushColor" class="studio-color" value="#ff4d6d">
          <input type="range" id="studioBrushSize" class="studio-mini-slider" min="2" max="32" step="1" value="8" title="Brush Radius">
        </div>
        <div class="lab-btn-row">
          <button type="button" id="studioGenChecker" class="lab-btn">Checker</button>
          <button type="button" id="studioGenStripes" class="lab-btn">Stripes</button>
          <button type="button" id="studioGenNet" class="lab-btn">Net</button>
          <button type="button" id="studioClearTex" class="lab-btn">Clear</button>
        </div>
        <div class="lab-btn-row">
          <label class="lab-btn lab-file-label">
            <span>Upload Image</span>
            <input type="file" id="studioUploadTex" class="lab-file-input" accept="image/*">
          </label>
          <button type="button" id="studioDownloadTex" class="lab-btn">Save .PNG</button>
        </div>
        <label class="lab-slider-row">
          <div class="lab-slider-meta">
            <span>UV Repeat X / Y</span>
            <span class="lab-slider-val" id="studioRepeatVal">1.0 × 1.0</span>
          </div>
          <div class="lab-btn-row">
            <input type="range" id="studioRepeatX" class="lab-slider" min="0.2" max="12" step="0.2" value="1">
            <input type="range" id="studioRepeatY" class="lab-slider" min="0.2" max="12" step="0.2" value="1">
          </div>
        </label>
      </div>

      <div class="lab-btn-row">
        <button type="button" id="studioResetMesh" class="lab-btn">Reset Selected Mesh</button>
      </div>
      <div id="studioStatus" class="lab-status-msg"></div>
    </div>
  `;

  host.appendChild(panel);

  const collapseBtn = panel.querySelector("#studioCollapseBtn");
  const studioBody = panel.querySelector("#studioBody");
  const meshSelect = panel.querySelector("#studioMeshSelect");
  const refreshMeshesBtn = panel.querySelector("#studioRefreshMeshes");
  const wireframeCb = panel.querySelector("#studioWireframe");
  const wireOverlayCb = panel.querySelector("#studioWireOverlay");
  const overlayColorInput = panel.querySelector("#studioOverlayColor");
  const overlayOpacityInput = panel.querySelector("#studioOverlayOpacity");
  const overlayOpVal = panel.querySelector("#studioOverlayOpVal");
  const matTypeEl = panel.querySelector("#studioMatType");
  const convertStdBtn = panel.querySelector("#studioConvertStd");
  const baseColorInput = panel.querySelector("#studioBaseColor");
  const doubleSideCb = panel.querySelector("#studioDoubleSide");
  const opacityInput = panel.querySelector("#studioOpacity");
  const opacityVal = panel.querySelector("#studioOpacityVal");
  const roughnessInput = panel.querySelector("#studioRoughness");
  const roughVal = panel.querySelector("#studioRoughVal");
  const metalnessInput = panel.querySelector("#studioMetalness");
  const metalVal = panel.querySelector("#studioMetalVal");
  const texSlotSelect = panel.querySelector("#studioTexSlot");
  const texCanvas = panel.querySelector("#studioTexCanvas");
  const texCtx = texCanvas.getContext("2d");
  const brushColorInput = panel.querySelector("#studioBrushColor");
  const brushSizeInput = panel.querySelector("#studioBrushSize");
  const checkerBtn = panel.querySelector("#studioGenChecker");
  const stripesBtn = panel.querySelector("#studioGenStripes");
  const netBtn = panel.querySelector("#studioGenNet");
  const clearTexBtn = panel.querySelector("#studioClearTex");
  const addLeftSockBtn = panel.querySelector("#studioAddLeftSock");
  const addRightSockBtn = panel.querySelector("#studioAddRightSock");
  const addThighNetBtn = panel.querySelector("#studioAddThighNet");
  const uploadTexInput = panel.querySelector("#studioUploadTex");
  const downloadTexBtn = panel.querySelector("#studioDownloadTex");
  const repeatXInput = panel.querySelector("#studioRepeatX");
  const repeatYInput = panel.querySelector("#studioRepeatY");
  const repeatVal = panel.querySelector("#studioRepeatVal");
  const resetMeshBtn = panel.querySelector("#studioResetMesh");
  const statusEl = panel.querySelector("#studioStatus");

  let selectedMesh = null;
  let activeSlot = null;
  let isPainting = false;

  function setStatus(msg) {
    if (statusEl) statusEl.textContent = msg;
  }

  function setExpanded(open) {
    collapseBtn.setAttribute("aria-expanded", String(open));
    collapseBtn.textContent = open ? "▾" : "▸";
    studioBody.hidden = !open;
    panel.classList.toggle("collapsed", !open);
  }

  collapseBtn.addEventListener("click", () => {
    const isOpen = collapseBtn.getAttribute("aria-expanded") === "true";
    setExpanded(!isOpen);
  });

  function getEditableMeshes() {
    const list = [];
    scene.traverse((obj) => {
      if (obj.isMesh && !obj.userData._isStudioOverlay) {
        list.push(obj);
      }
    });
    return list;
  }

  function getPrimaryMaterial(mesh) {
    if (!mesh) return null;
    return Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
  }

  function snapshotOriginalMaterial(mesh) {
    if (!mesh || mesh.userData._studioOrigState) return;
    const mat = getPrimaryMaterial(mesh);
    mesh.userData._studioOrigState = {
      material: mesh.material,
      wireframe: mat ? Boolean(mat.wireframe) : false,
      side: mat ? mat.side : THREE.FrontSide,
      opacity: mat && mat.opacity !== undefined ? mat.opacity : 1,
      transparent: mat ? Boolean(mat.transparent) : false,
      color: mat?.color ? mat.color.getHex() : null,
      roughness: mat?.roughness !== undefined ? mat.roughness : null,
      metalness: mat?.metalness !== undefined ? mat.metalness : null,
      map: mat?.map ?? null,
    };
  }

  function ensureEditableStandardMaterial(mesh) {
    snapshotOriginalMaterial(mesh);
    const current = getPrimaryMaterial(mesh);
    if (!current || current.isShaderMaterial) {
      let existingTex = null;
      if (current?.uniforms) {
        for (const u of Object.values(current.uniforms)) {
          if (u?.value?.isTexture && !u.value.isDataTexture) {
            existingTex = u.value;
            break;
          }
        }
      }
      const stdMat = new THREE.MeshStandardMaterial({
        color: 0xd8dfe3,
        map: existingTex,
        roughness: parseFloat(roughnessInput.value) || 0.7,
        metalness: parseFloat(metalnessInput.value) || 0.05,
        side: current?.side ?? THREE.FrontSide,
        transparent: Boolean(current?.transparent),
        opacity: parseFloat(opacityInput.value) || 1,
        wireframe: Boolean(current?.wireframe),
      });
      mesh.material = stdMat;
      setStatus(`Converted ${mesh.name || "mesh"} to StandardMaterial.`);
      return stdMat;
    }
    return current;
  }

  function getOverlayMesh(mesh) {
    if (!mesh) return null;
    return mesh.children.find((c) => c.userData._isStudioOverlay) || null;
  }

  function syncOverlay(mesh) {
    if (!mesh) return;
    let overlay = getOverlayMesh(mesh);
    if (wireOverlayCb.checked) {
      if (!overlay) {
        const mat = new THREE.MeshBasicMaterial({
          color: new THREE.Color(overlayColorInput.value),
          wireframe: true,
          transparent: true,
          opacity: parseFloat(overlayOpacityInput.value),
          depthTest: true,
          polygonOffset: true,
          polygonOffsetFactor: -1,
        });
        overlay = new THREE.Mesh(mesh.geometry, mat);
        overlay.name = "_StudioWireOverlay";
        overlay.userData._isStudioOverlay = true;
        overlay.raycast = () => {};
        mesh.add(overlay);
      } else {
        overlay.material.color.set(overlayColorInput.value);
        overlay.material.opacity = parseFloat(overlayOpacityInput.value);
        overlay.visible = true;
      }
    } else if (overlay) {
      mesh.remove(overlay);
      overlay.material.dispose();
    }
  }

  function collectTextureSlots(mesh) {
    const slots = [];
    const mat = getPrimaryMaterial(mesh);
    if (!mat) return slots;

    if (mat.isShaderMaterial && mat.uniforms) {
      for (const [key, uniform] of Object.entries(mat.uniforms)) {
        if (uniform?.value?.isTexture) {
          slots.push({
            label: `uniform.${key}`,
            kind: "uniform",
            key,
            owner: mat.uniforms[key],
            texture: uniform.value,
          });
        }
      }
    } else {
      for (const key of [
        "map",
        "normalMap",
        "roughnessMap",
        "bumpMap",
        "alphaMap",
      ]) {
        if (key in mat) {
          slots.push({
            label: mat[key] ? `mat.${key}` : `mat.${key} (empty)`,
            kind: "material",
            key,
            owner: mat,
            texture: mat[key] || null,
          });
        }
      }
    }
    return slots;
  }

  function drawPreviewTexture(tex) {
    texCtx.clearRect(0, 0, texCanvas.width, texCanvas.height);
    if (!tex) {
      texCtx.fillStyle = "#182226";
      texCtx.fillRect(0, 0, texCanvas.width, texCanvas.height);
      texCtx.fillStyle = "#9cb0aa";
      texCtx.font = "11px sans-serif";
      texCtx.textAlign = "center";
      texCtx.fillText("No texture image", texCanvas.width / 2, 84);
      return;
    }

    const img = tex.image;
    if (
      img &&
      (img instanceof HTMLCanvasElement ||
        img instanceof HTMLImageElement ||
        img instanceof ImageBitmap)
    ) {
      try {
        texCtx.drawImage(img, 0, 0, texCanvas.width, texCanvas.height);
      } catch {
        texCtx.fillStyle = "#263338";
        texCtx.fillRect(0, 0, texCanvas.width, texCanvas.height);
      }
    } else {
      texCtx.fillStyle = "#263338";
      texCtx.fillRect(0, 0, texCanvas.width, texCanvas.height);
      texCtx.fillStyle = "#cfad74";
      texCtx.font = "11px sans-serif";
      texCtx.textAlign = "center";
      texCtx.fillText("DataTexture", texCanvas.width / 2, 84);
    }

    if (tex.repeat) {
      repeatXInput.value = String(clampVal(tex.repeat.x, 0.2, 12));
      repeatYInput.value = String(clampVal(tex.repeat.y, 0.2, 12));
      repeatVal.textContent = `${tex.repeat.x.toFixed(1)} × ${tex.repeat.y.toFixed(1)}`;
    }
  }

  function clampVal(v, lo, hi) {
    return Math.min(hi, Math.max(lo, v));
  }

  function syncControlsFromMesh() {
    if (!selectedMesh) return;
    const mat = getPrimaryMaterial(selectedMesh);
    const overlay = getOverlayMesh(selectedMesh);

    wireframeCb.checked = Boolean(mat?.wireframe);
    wireOverlayCb.checked = Boolean(overlay?.visible);
    if (overlay) {
      overlayColorInput.value = `#${overlay.material.color.getHexString()}`;
      overlayOpacityInput.value = String(overlay.material.opacity);
      overlayOpVal.textContent = overlay.material.opacity.toFixed(2);
    }

    matTypeEl.textContent = mat?.isShaderMaterial
      ? "Shader"
      : mat?.type?.replace("Mesh", "").replace("Material", "") || "Mat";
    convertStdBtn.disabled = !mat?.isShaderMaterial;

    doubleSideCb.checked = mat?.side === THREE.DoubleSide;
    const op = mat?.opacity !== undefined ? mat.opacity : 1;
    opacityInput.value = String(op);
    opacityVal.textContent = op.toFixed(2);

    if (mat?.color) {
      baseColorInput.value = `#${mat.color.getHexString()}`;
    } else {
      baseColorInput.value = "#ffffff";
    }

    const r = mat?.roughness !== undefined ? mat.roughness : 0.7;
    const m = mat?.metalness !== undefined ? mat.metalness : 0.05;
    roughnessInput.value = String(r);
    roughVal.textContent = r.toFixed(2);
    metalnessInput.value = String(m);
    metalVal.textContent = m.toFixed(2);

    const slots = collectTextureSlots(selectedMesh);
    texSlotSelect.innerHTML = "";
    slots.forEach((slot, idx) => {
      const opt = document.createElement("option");
      opt.value = String(idx);
      opt.textContent = slot.label;
      texSlotSelect.appendChild(opt);
    });

    activeSlot = slots[0] || null;
    drawPreviewTexture(activeSlot?.texture || null);
    texSlotSelect._slots = slots;
  }

  function refreshMeshList(preferredMesh = null) {
    const meshes = getEditableMeshes();
    const prevMesh = preferredMesh || selectedMesh;
    meshSelect.innerHTML = "";

    meshes.forEach((mesh, idx) => {
      const opt = document.createElement("option");
      opt.value = mesh.uuid;
      opt.textContent =
        mesh.name || `${mesh.geometry?.type || "Mesh"} #${idx + 1}`;
      meshSelect.appendChild(opt);
    });

    const match = meshes.find((m) => m === prevMesh) || meshes[0] || null;
    selectedMesh = match;
    if (match) meshSelect.value = match.uuid;
    syncControlsFromMesh();
  }

  function ensureCanvasTextureOnActiveSlot() {
    if (!selectedMesh) return null;

    if (activeSlot?.texture?.image instanceof HTMLCanvasElement) {
      return activeSlot.texture;
    }

    let mat = getPrimaryMaterial(selectedMesh);
    if (!mat || mat.isShaderMaterial) {
      mat = ensureEditableStandardMaterial(selectedMesh);
      syncControlsFromMesh();
    }

    const canvas = document.createElement("canvas");
    canvas.width = 512;
    canvas.height = 512;
    const ctx = canvas.getContext("2d");

    if (activeSlot?.texture?.image) {
      try {
        ctx.drawImage(activeSlot.texture.image, 0, 0, 512, 512);
      } catch {
        ctx.fillStyle = "#cbd5e1";
        ctx.fillRect(0, 0, 512, 512);
      }
    } else {
      ctx.fillStyle = baseColorInput.value || "#cbd5e1";
      ctx.fillRect(0, 0, 512, 512);
    }

    const canvasTex = new THREE.CanvasTexture(canvas);
    canvasTex.wrapS = THREE.RepeatWrapping;
    canvasTex.wrapT = THREE.RepeatWrapping;
    canvasTex.colorSpace = THREE.SRGBColorSpace;
    canvasTex.needsUpdate = true;

    const slotKey = activeSlot?.kind === "material" ? activeSlot.key : "map";
    mat[slotKey] = canvasTex;
    mat.needsUpdate = true;
    syncControlsFromMesh();
    return canvasTex;
  }

  function applyPaintedCanvasToTexture(drawFn) {
    const tex = ensureCanvasTextureOnActiveSlot();
    if (!tex) return;
    const canvas = tex.image;
    const ctx = canvas.getContext("2d");
    drawFn(ctx, canvas.width, canvas.height);
    tex.needsUpdate = true;
    drawPreviewTexture(tex);
    if (onTextureEdited) onTextureEdited();
  }

  // --- Event Listeners ---
  if (layerSpawner && addLeftSockBtn) {
    addLeftSockBtn.addEventListener("click", () => {
      const m = layerSpawner.spawnNetLayer({
        legIndex: 0,
        minV: 0.03,
        maxV: 0.42,
        netPattern: true,
        label: "LeftNetSock",
      });
      refreshMeshList(m);
      if (onMeshListChange) onMeshListChange();
      setStatus(`Spawned ${m.name} (casts yarn shadow).`);
    });
  }

  if (layerSpawner && addRightSockBtn) {
    addRightSockBtn.addEventListener("click", () => {
      const m = layerSpawner.spawnNetLayer({
        legIndex: 1,
        minV: 0.03,
        maxV: 0.42,
        netPattern: true,
        label: "RightNetSock",
      });
      refreshMeshList(m);
      if (onMeshListChange) onMeshListChange();
      setStatus(`Spawned ${m.name} (casts yarn shadow).`);
    });
  }

  if (layerSpawner && addThighNetBtn) {
    addThighNetBtn.addEventListener("click", () => {
      const m = layerSpawner.spawnNetLayer({
        legIndex: 0,
        minV: 0.42,
        maxV: 0.74,
        netPattern: true,
        label: "LeftThighNet",
      });
      refreshMeshList(m);
      if (onMeshListChange) onMeshListChange();
      setStatus(`Spawned ${m.name} (casts yarn shadow).`);
    });
  }
  refreshMeshesBtn.addEventListener("click", () => refreshMeshList());

  meshSelect.addEventListener("change", () => {
    const meshes = getEditableMeshes();
    selectedMesh = meshes.find((m) => m.uuid === meshSelect.value) || null;
    syncControlsFromMesh();
  });

  wireframeCb.addEventListener("change", () => {
    if (!selectedMesh) return;
    snapshotOriginalMaterial(selectedMesh);
    const mats = Array.isArray(selectedMesh.material)
      ? selectedMesh.material
      : [selectedMesh.material];
    for (const mat of mats) {
      if (mat && "wireframe" in mat) mat.wireframe = wireframeCb.checked;
    }
  });

  wireOverlayCb.addEventListener("change", () => syncOverlay(selectedMesh));
  overlayColorInput.addEventListener("input", () => syncOverlay(selectedMesh));
  overlayOpacityInput.addEventListener("input", () => {
    overlayOpVal.textContent = parseFloat(overlayOpacityInput.value).toFixed(2);
    syncOverlay(selectedMesh);
  });

  convertStdBtn.addEventListener("click", () => {
    if (!selectedMesh) return;
    ensureEditableStandardMaterial(selectedMesh);
    syncControlsFromMesh();
    if (onMeshListChange) onMeshListChange();
  });

  baseColorInput.addEventListener("input", () => {
    if (!selectedMesh) return;
    const mat = ensureEditableStandardMaterial(selectedMesh);
    mat.color.set(baseColorInput.value);
    mat.needsUpdate = true;
    syncControlsFromMesh();
  });

  doubleSideCb.addEventListener("change", () => {
    if (!selectedMesh) return;
    snapshotOriginalMaterial(selectedMesh);
    const mat = getPrimaryMaterial(selectedMesh);
    if (mat) {
      mat.side = doubleSideCb.checked ? THREE.DoubleSide : THREE.FrontSide;
      mat.needsUpdate = true;
    }
  });

  opacityInput.addEventListener("input", () => {
    const val = parseFloat(opacityInput.value);
    opacityVal.textContent = val.toFixed(2);
    if (!selectedMesh) return;
    snapshotOriginalMaterial(selectedMesh);
    const mat = getPrimaryMaterial(selectedMesh);
    if (mat) {
      mat.transparent = val < 1;
      mat.opacity = val;
      mat.needsUpdate = true;
    }
  });

  roughnessInput.addEventListener("input", () => {
    const val = parseFloat(roughnessInput.value);
    roughVal.textContent = val.toFixed(2);
    if (!selectedMesh) return;
    const mat = ensureEditableStandardMaterial(selectedMesh);
    mat.roughness = val;
  });

  metalnessInput.addEventListener("input", () => {
    const val = parseFloat(metalnessInput.value);
    metalVal.textContent = val.toFixed(2);
    if (!selectedMesh) return;
    const mat = ensureEditableStandardMaterial(selectedMesh);
    mat.metalness = val;
  });

  texSlotSelect.addEventListener("change", () => {
    const slots = texSlotSelect._slots || [];
    activeSlot = slots[Number(texSlotSelect.value)] || null;
    drawPreviewTexture(activeSlot?.texture || null);
  });

  // 2D Brush Painting on Texture Preview Canvas
  function paintAtPointer(e) {
    const tex = ensureCanvasTextureOnActiveSlot();
    if (!tex) return;
    const rect = texCanvas.getBoundingClientRect();
    const u = (e.clientX - rect.left) / Math.max(1, rect.width);
    const v = (e.clientY - rect.top) / Math.max(1, rect.height);
    const canvas = tex.image;
    const ctx = canvas.getContext("2d");
    const radius =
      (parseFloat(brushSizeInput.value) / texCanvas.width) * canvas.width;

    ctx.fillStyle = brushColorInput.value;
    ctx.beginPath();
    ctx.arc(u * canvas.width, v * canvas.height, radius, 0, Math.PI * 2);
    ctx.fill();

    tex.needsUpdate = true;
    drawPreviewTexture(tex);
    if (onTextureEdited) onTextureEdited();
  }

  texCanvas.addEventListener("pointerdown", (e) => {
    isPainting = true;
    texCanvas.setPointerCapture(e.pointerId);
    paintAtPointer(e);
  });
  texCanvas.addEventListener("pointermove", (e) => {
    if (isPainting) paintAtPointer(e);
  });
  for (const ev of ["pointerup", "pointercancel"]) {
    texCanvas.addEventListener(ev, () => {
      isPainting = false;
    });
  }

  checkerBtn.addEventListener("click", () => {
    applyPaintedCanvasToTexture((ctx, w, h) => {
      const cells = 8;
      const cw = w / cells;
      const ch = h / cells;
      for (let y = 0; y < cells; y++) {
        for (let x = 0; x < cells; x++) {
          ctx.fillStyle = (x + y) % 2 === 0 ? brushColorInput.value : "#e2e8f0";
          ctx.fillRect(x * cw, y * ch, cw, ch);
        }
      }
    });
    setStatus("Applied checkerboard pattern.");
  });

  stripesBtn.addEventListener("click", () => {
    applyPaintedCanvasToTexture((ctx, w, h) => {
      const stripes = 12;
      const sh = h / stripes;
      for (let y = 0; y < stripes; y++) {
        ctx.fillStyle = y % 2 === 0 ? brushColorInput.value : "#1e293b";
        ctx.fillRect(0, y * sh, w, sh);
      }
    });
    setStatus("Applied stripes pattern.");
  });

  netBtn.addEventListener("click", () => {
    applyPaintedCanvasToTexture((ctx, w, h) => {
      ctx.fillStyle = "#000000";
      ctx.fillRect(0, 0, w, h);
      ctx.strokeStyle = brushColorInput.value || "#ffffff";
      ctx.lineWidth = Math.max(2, Math.round(w / 96));
      const step = Math.max(16, Math.round(w / 16));
      for (let i = -w; i < w * 2; i += step) {
        ctx.beginPath();
        ctx.moveTo(i, 0);
        ctx.lineTo(i + w, h);
        ctx.stroke();

        ctx.beginPath();
        ctx.moveTo(i, h);
        ctx.lineTo(i + w, 0);
        ctx.stroke();
      }
    });
    setStatus("Applied diamond net pattern.");
  });

  clearTexBtn.addEventListener("click", () => {
    applyPaintedCanvasToTexture((ctx, w, h) => {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, w, h);
    });
    setStatus("Cleared texture canvas to white.");
  });

  uploadTexInput.addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    if (!file || !selectedMesh) return;
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      if (
        activeSlot?.kind === "uniform" &&
        activeSlot.texture?.image instanceof HTMLCanvasElement
      ) {
        const c = activeSlot.texture.image;
        const ctx = c.getContext("2d");
        ctx.clearRect(0, 0, c.width, c.height);
        ctx.drawImage(img, 0, 0, c.width, c.height);
        activeSlot.texture.needsUpdate = true;
        drawPreviewTexture(activeSlot.texture);
      } else {
        const tex = new THREE.Texture(img);
        tex.wrapS = THREE.RepeatWrapping;
        tex.wrapT = THREE.RepeatWrapping;
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.needsUpdate = true;

        if (activeSlot?.kind === "uniform") {
          activeSlot.owner.value = tex;
        } else {
          const mat = ensureEditableStandardMaterial(selectedMesh);
          const key = activeSlot?.kind === "material" ? activeSlot.key : "map";
          mat[key] = tex;
          mat.needsUpdate = true;
        }
        syncControlsFromMesh();
      }
      setStatus(`Loaded texture: ${file.name}`);
    };
    img.src = url;
    uploadTexInput.value = "";
  });

  downloadTexBtn.addEventListener("click", () => {
    const link = document.createElement("a");
    link.download = `${selectedMesh?.name || "texture"}.png`;
    link.href = texCanvas.toDataURL("image/png");
    link.click();
    setStatus("Saved active texture as .PNG.");
  });

  function updateUvRepeat() {
    const rx = parseFloat(repeatXInput.value);
    const ry = parseFloat(repeatYInput.value);
    repeatVal.textContent = `${rx.toFixed(1)} × ${ry.toFixed(1)}`;
    const tex = activeSlot?.texture;
    if (tex && tex.repeat) {
      tex.wrapS = THREE.RepeatWrapping;
      tex.wrapT = THREE.RepeatWrapping;
      tex.repeat.set(rx, ry);
      tex.needsUpdate = true;
    }
  }

  repeatXInput.addEventListener("input", updateUvRepeat);
  repeatYInput.addEventListener("input", updateUvRepeat);

  resetMeshBtn.addEventListener("click", () => {
    if (!selectedMesh) return;
    const orig = selectedMesh.userData._studioOrigState;
    const overlay = getOverlayMesh(selectedMesh);
    if (overlay) {
      selectedMesh.remove(overlay);
      overlay.material.dispose();
    }
    if (orig) {
      if (selectedMesh.material !== orig.material) {
        selectedMesh.material?.dispose?.();
        selectedMesh.material = orig.material;
      }
      const mat = getPrimaryMaterial(selectedMesh);
      if (mat) {
        if ("wireframe" in mat) mat.wireframe = orig.wireframe;
        mat.side = orig.side;
        mat.opacity = orig.opacity;
        mat.transparent = orig.transparent;
        if (orig.color !== null && mat.color) mat.color.setHex(orig.color);
        if (orig.roughness !== null) mat.roughness = orig.roughness;
        if (orig.metalness !== null) mat.metalness = orig.metalness;
        if (orig.map !== undefined && "map" in mat) mat.map = orig.map;
        mat.needsUpdate = true;
      }
      delete selectedMesh.userData._studioOrigState;
    }
    syncControlsFromMesh();
    setStatus(`Reset ${selectedMesh.name || "mesh"} to default.`);
  });

  refreshMeshList();

  return {
    openForMesh(mesh) {
      setExpanded(true);
      refreshMeshList(mesh);
      setStatus(`Editing ${mesh?.name || "selected mesh"}`);
    },
    refreshMeshList,
  };
}
