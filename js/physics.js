import * as THREE from "three";
import { createTextiles } from "./textiles.js";
import { clothSound } from "./audio.js";
import { initLabControls } from "./lab-controls.js";

/**
 * ============================================================================
 * CENTRALIZED PHYSICS CONFIGURATION (`PHYSICS_CONFIG`)
 * ============================================================================
 * Real-time simulation tuning constants shared by both the pleated skirt solver
 * (Verlet integration + Position-Based Dynamics constraints) and the stocking
 * pinch solver (damped spring-mass surface patch).
 *
 * All fields can be adjusted live from the Lab Inspector panel (`lab-controls.js`).
 */
export const PHYSICS_CONFIG = {
  // --- Fixed Time-Stepping & Sleep Budget ---
  /** Fixed physics integration substep in seconds (~90 Hz). Smaller values increase stability for stiff springs at higher CPU cost; larger values save CPU but soften constraint resolution. */
  substepDt: 1 / 90,
  /** Maximum per-frame delta-time clamp in seconds. Prevents integration spikes after tab switches or slow frames. */
  maxFrameDt: 0.055,
  /** Seconds the skirt simulation stays awake after wind or pointer interaction before sleeping to save CPU. */
  sleepWakeDuration: 3.1,

  // --- Skirt Gravity & Velocity Damping ---
  /** Vertical gravitational acceleration applied to skirt cloth particles. More negative = heavier fabric drape and deeper hem sag; closer to 0 = floaty, low-gravity skirt. */
  gravity: -7.15,
  /** Exponential velocity damping rate for free-swinging skirt cloth. Increasing settles motion faster with less rebound; decreasing preserves long oscillatory sway. */
  damping: 3.85,
  /** Exponential velocity damping rate while the skirt is actively pinched/held by the pointer. Increasing eliminates overshoot; decreasing softens pointer follow. */
  heldDamping: 4.3,

  // --- Skirt PBD Constraint Solver ---
  /** Number of Position-Based Dynamics constraint relaxation iterations per substep. Increasing produces crisper, less stretchy pleats; decreasing makes fabric softer/stretchier. */
  stiffnessIterations: 3,
  /** Global stiffness multiplier [0.1..2.0] applied to skirt structural, shear, bend, and pleat-memory links. Increasing stiffens pleats; decreasing makes cloth limp. */
  structuralStiffness: 1.0,
  /** Minimum radial collision clearance (scene units) between skirt particles and the mannequin body hull. Increasing expands silhouette clearance; decreasing hugs legs tighter. */
  skirtBodyPadding: 0.021,

  // --- Aerodynamics & Wind Field ---
  /** Master multiplier for gust speed and aerodynamic pressure on the skirt. 0 = completely still air; increasing generates stronger billowing and sideways drift. */
  windStrength: 1.0,
  /** Duration in seconds of one periodic gust cycle. Decreasing triggers more frequent gusts; increasing creates longer calm pauses between gusts. */
  windGustPeriod: 2.0,
  /** Multiplier for spatial/temporal harmonic wind ripples across pleats. 0 = smooth uniform flow; increasing adds fluttery turbulence. */
  windTurbulence: 1.0,
  /** Upward aerodynamic lift coefficient inside the open skirt hem. Increasing lifts lower panels higher; decreasing keeps gusts mostly horizontal. */
  windLiftFactor: 0.73,
  /** Base peak gust velocity in scene units/sec before applying `windStrength`. */
  windBaseSpeed: 4.58,

  // --- Stocking Grab Spring-Damper & Pointer Pull ---
  /** Spring stiffness pulling grabbed stocking nodes toward the pointer target. Increasing creates snappy hand tracking; decreasing feels softer and more compliant. */
  stockingSpringHeld: 760,
  /** Base rebound spring stiffness after releasing a stocking pinch. Increasing snaps fabric back faster; decreasing slows elastic recovery. */
  stockingSpringRelease: 180,
  /** Neighbor shear-coupling stiffness while grabbed. Increasing pulls a wider, smooth tent; decreasing concentrates pull around the fingertip. */
  stockingNeighborCouplingHeld: 70,
  /** Neighbor shear-coupling stiffness while rebounding after release. */
  stockingNeighborCouplingRelease: 110,
  /** Velocity damping rate on grabbed stocking vertices while held. Increasing reduces jitter during fast drags; decreasing lets the dome oscillate. */
  stockingDampingHeld: 34,
  /** Scalar multiplier on pointer pull displacement and depth pull-out for both skirt and stockings. Increasing amplifies stretch per pixel (easier tearing); decreasing gives finer control. */
  pointerPullStrength: 1.0,
};

const TAU = Math.PI * 2;

const clamp = THREE.MathUtils.clamp;

const scene = new THREE.Scene();

const camera = new THREE.OrthographicCamera(-2, 2, 1.4, -1.4, 0.03, 25);

const canvas = document.querySelector("#scene");

const renderer = (() => {
  try {
    return new THREE.WebGLRenderer({
      canvas,
      alpha: true,
      antialias: true,
      powerPreference: "high-performance",
      preserveDrawingBuffer: false,
    });
  } catch (e) {
    const error = document.querySelector("#error");
    error.hidden = false;
    error.textContent =
      "当前浏览器未能启动 3D 视窗。请启用硬件加速，再用 Chrome 或 Edge 打开此页。";
    throw e;
  }
})();

renderer.setClearColor(0x000000, 0);

renderer.outputColorSpace = THREE.SRGBColorSpace;

// Procedural textile & weave textures (canvas-generated maps for stockings, skirt, wool)
const wardrobe = createTextiles(renderer);

// Active garment material state (color, skirt style, denier, elasticity)
const fabric = { color: 0, skirt: 0, denier: 20, elastic: 65 };

const inspectionLight = { value: 0 };

// Uniforms shared by the skirt & skirtPile ShaderMaterials
const skirtUniforms = {
  inspectionLight,
  skirtStyle: { value: 0 },
  tartanTile: { value: wardrobe.skirts[1].map },
  woolTile: { value: wardrobe.brushedWool },
};

// Root group holding mannequin body, skin, stockings, and skirt meshes
const body = new THREE.Group();
body.name = "MannequinBodyGroup";
scene.add(body);

const torsoHeight = 3.92;

// Encode the current hanging edge by azimuth for a soft contact shadow on both legs.

const edgeBins = 192,
  edgePixels = new Uint8Array(edgeBins * 4);

const edgeTexture = new THREE.DataTexture(
  edgePixels,
  edgeBins,
  1,
  THREE.RGBAFormat,
);

edgeTexture.wrapS = THREE.RepeatWrapping;
edgeTexture.minFilter = THREE.LinearFilter;
edgeTexture.magFilter = THREE.LinearFilter;

const edgeHeight = new Float32Array(edgeBins),
  edgeRadius = new Float32Array(edgeBins);

const shadowState = {
  skirtContactShadow: true,
  stockingYarnShadow: true,
};

function updateEdgeShadow(attribute, segments) {
  if (!shadowState.skirtContactShadow) {
    for (let k = 0; k < edgeBins; k++) {
      const i = 4 * k;
      edgePixels[i] = 255;
      edgePixels[i + 1] = 0;
      edgePixels[i + 2] = 0;
      edgePixels[i + 3] = 255;
    }
    edgeTexture.needsUpdate = true;
    return;
  }

  edgeHeight.fill(Infinity);

  const sectorAngle = (x, z) => (Math.atan2(x, z + 0.048) / TAU) * edgeBins;

  for (let i = 0; i < segments; i++) {
    const x = attribute.getX(i),
      z = attribute.getZ(i),
      x1 = attribute.getX(i + 1),
      z1 = attribute.getZ(i + 1);

    const a = sectorAngle(x, z);
    let b = sectorAngle(x1, z1);

    if (b - a > edgeBins / 2) b -= edgeBins;
    if (b - a < -edgeBins / 2) b += edgeBins;

    const y = attribute.getY(i),
      y1 = attribute.getY(i + 1);

    for (
      let k = Math.ceil(Math.min(a, b) - 0.5);
      k <= Math.floor(Math.max(a, b) - 0.5);
      k++
    ) {
      const t = (k + 0.5 - a) / (b - a || 1),
        bin = (k + edgeBins) % edgeBins,
        h = y + (y1 - y) * t;

      if (h < edgeHeight[bin]) {
        edgeHeight[bin] = h;
        edgeRadius[bin] = Math.hypot(
          x + (x1 - x) * t,
          z + (z1 - z) * t + 0.048,
        );
      }
    }
  }

  for (let k = 0; k < edgeBins; k++) {
    const i = 4 * k;

    edgePixels[i] = 255 * clamp((edgeHeight[k] - 2.1) / 1.9, 0, 1);

    edgePixels[i + 1] = 255 * clamp(edgeRadius[k] / 1.95, 0, 1);
    edgePixels[i + 3] = 255;
  }

  edgeTexture.needsUpdate = true;
}

const vertexShader = `
  varying vec2 vUv;
  varying vec3 vLocal;
  varying vec3 vPoint;
  varying vec3 vNormal;

  void main() {
    vLocal = position;
    vUv = uv;
    vec4 worldPos = modelMatrix * vec4(position, 1.0);
    vPoint = worldPos.xyz;
    vNormal = mat3(modelMatrix) * normal;
    gl_Position = projectionMatrix * viewMatrix * worldPos;
  }
`;

// Shared GLSL lighting, noise, and skirt-hem contact shadow helpers.
const common = `
  uniform float inspectionLight;
  uniform sampler2D edgeTexture;
  varying vec3 vLocal;
  varying vec2 vUv;
  varying vec3 vPoint;
  varying vec3 vNormal;

  const float tau = 6.2831853;

  // Footprint filter fades yarn detail above the pixel sampling frequency.
  float band(float phase) {
    return cos(phase * tau) * exp(-3.2 * pow(fwidth(phase), 2.0));
  }

  float hash(vec2 p) {
    p = fract(p * vec2(0.1031, 0.11369));
    p += dot(p, p.yx + 19.19);
    return fract((p.x + p.y) * p.x);
  }

  float noise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
      mix(hash(i + vec2(0.0, 1.0)), hash(i + 1.0), f.x),
      f.y
    );
  }

  float bell(float x, float center, float radius) {
    float t = (x - center) / radius;
    return exp(-t * t);
  }

  float hemLight(vec3 p) {
    vec2 radial = vec2(p.x, p.z + 0.048);
    vec2 edge = texture2D(edgeTexture, vec2(atan(radial.x, radial.y) / tau, 0.5)).rg;
    float hem = 2.1 + 1.9 * edge.r;
    float air = clamp(1.95 * edge.g - length(radial), 0.0, 0.55);
    float below = hem - p.y;

    float legacy =
      0.50 +
      0.36 * smoothstep(-0.018, 0.11 + air * 0.36, below) +
      0.14 * smoothstep(0.012, 0.05 + 0.18 * air, below);

    float penumbra = 0.10 + 0.59 * air;
    float opening =
      0.52 +
      0.12 * air +
      0.43 * smoothstep(-penumbra, 0.25 + penumbra, below) +
      0.05 * smoothstep(0.0, penumbra, below);

    return mix(legacy, min(1.0, opening), smoothstep(2.64, 2.99, p.y));
  }

  // Studio lamps stay in world space; only the viewing vector follows the camera.
  vec3 studioDirection(vec3 direction) {
    return normalize(direction * mat3(viewMatrix));
  }

  vec3 keyLight() {
    return normalize(
      mix(vec3(-0.72, 0.64, 0.91), studioDirection(vec3(-1.0, 0.22, 0.15)), inspectionLight)
    );
  }

  float seatCavity(vec3 p) {
    return (
      smoothstep(0.14, 0.39, -p.z) *
      bell(p.x, 0.0, 0.092) *
      smoothstep(3.02, 3.21, p.y) *
      (1.0 - smoothstep(3.38, 3.78, p.y))
    );
  }

  float seatContact(vec3 p, vec3 normal) {
    float ax = abs(p.x);
    float foldY = 3.008 + 0.72 * (ax - 0.275) * (ax - 0.275) + 0.035 * bell(ax, 0.0, 0.11);
    float span = smoothstep(0.004, 0.080, ax) * (1.0 - smoothstep(0.44, 0.72, ax));
    float contact =
      0.145 * bell(p.y, foldY - 0.006, 0.049) +
      0.048 * bell(p.y, foldY - 0.032, 0.12);
    return (
      1.0 -
      0.16 * seatCavity(p) -
      span * contact * smoothstep(0.18, 0.70, -normal.z) * (0.58 + 0.42 * smoothstep(-0.1, 0.6, -normal.y))
    );
  }

  vec3 edgeLight() {
    return normalize(vec3(0.81, 0.34, -0.91));
  }

  vec3 sightLine() {
    return studioDirection(vec3(0.0, 0.0, 1.0));
  }
`;

const photo = new THREE.TextureLoader().load("assets/textures/photo.png");

const grain = new THREE.TextureLoader().load("assets/textures/grain.png");
grain.wrapS = grain.wrapT = THREE.RepeatWrapping;
grain.anisotropy = Math.min(4, renderer.capabilities.getMaxAnisotropy());

// Packed, seamless skin fields: perfusion, pigmentation, and follicle height.
const dermis = new THREE.TextureLoader().load("assets/textures/dermis.jpg");
dermis.wrapS = dermis.wrapT = THREE.RepeatWrapping;
dermis.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());

const skinLayers = `
  uniform sampler2D dermis;
  uniform sampler2D grain;
  uniform float skinTiles;
  uniform vec2 skinOffset;

  struct SkinLayer {
    vec3 color;
    vec3 normal;
    float roughness;
  };

  SkinLayer skinAtUV(
    vec3 outward,
    float warmth,
    float golden,
    float dryness,
    float u,
    float tiles,
    vec2 offset
  ) {
    float az = u * tau;
    vec2 coord = vec2(u * tiles, vLocal.y * 1.55) + offset;
    coord += 0.023 * vec2(sin(az * 2.0 + vLocal.y * 2.6), cos(az + vLocal.y * 3.2));

    vec2 wide = vec2(u, vLocal.y * 0.61) + offset * 0.37;
    vec3 field = texture2D(dermis, coord).rgb;
    vec3 broad = texture2D(dermis, wide).rgb;

    float blood = (field.r - 0.50) * 0.98 + (broad.r - 0.50) * 0.78 + warmth;
    float pigment = (field.g - 0.50) * 0.69 + (broad.g - 0.50) * 0.42;
    float follicle = max(0.0, 0.535 - field.b);

    vec3 albedo = vec3(0.931, 0.745, 0.660);
    albedo += blood * vec3(0.044, -0.076, -0.059);
    albedo -= pigment * vec3(0.084, 0.110, 0.099);
    albedo += golden * vec3(0.021, 0.011, -0.044) - follicle * vec3(0.19, 0.23, 0.20);

    vec2 grainUv = coord * 3.0 + 0.032 * field.rg;
    vec3 grainSample = texture2D(grain, grainUv).rgb;
    vec2 ridge = vec2(
      textureOffset(dermis, coord, ivec2(1, 0)).b - field.b,
      textureOffset(dermis, coord, ivec2(0, 1)).b - field.b
    );

    vec2 slope = (grainSample.rg - 0.502) * 0.49 - ridge * 0.83;
    vec3 tangent = normalize(cross(vec3(0.0, 1.0, 0.0), outward));
    vec3 bitangent = normalize(cross(outward, tangent));

    SkinLayer skin;
    skin.normal = normalize(outward + slope.x * tangent + slope.y * bitangent);
    skin.color = albedo + (grainSample.b - 0.55) * 0.025;
    skin.roughness = clamp(0.48 + dryness + (field.b - 0.52) * 0.23 + (broad.g - 0.5) * 0.14, 0.37, 0.64);
    return skin;
  }

  SkinLayer sampleSkin(vec3 N, float warmth, float golden, float dryness) {
    return skinAtUV(N, warmth, golden, dryness, vUv.x, skinTiles, skinOffset);
  }

  SkinLayer pelvicSkin(vec3 N) {
    float u = 0.5 + atan(vLocal.x, vLocal.z + 0.05) / tau;
    return skinAtUV(N, 0.04, 0.22, 0.0, u, 5.0, vec2(0.51, 0.31));
  }

  // Dielectric microfacet lobe with finite softbox footprint; pores modulate roughness.
  float skinReflection(vec3 N, vec3 V, vec3 L, float roughness) {
    vec3 H = normalize(V + L);
    float nl = max(dot(N, L), 0.0);
    float nv = max(dot(N, V), 0.025);
    float nh = max(dot(N, H), 0.0);

    float a2 = pow(roughness, 4.0) + 0.017;
    float d = nh * nh * (a2 - 1.0) + 1.0;
    float distribution = a2 / (3.14159 * d * d);
    float visibility =
      0.5 / max(0.001, nv * sqrt(nl * nl * (1.0 - a2) + a2) + nl * sqrt(nv * nv * (1.0 - a2) + a2));
    float fresnel = 0.031 + 0.969 * pow(1.0 - clamp(dot(V, H), 0.0, 1.0), 5.0);

    return distribution * visibility * fresnel * nl;
  }

  vec3 illuminateSkin(SkinLayer skin, float contact, float cavity) {
    vec3 N = skin.normal;
    vec3 V = sightLine();
    vec3 L = normalize(vec3(-0.73, 0.52, 0.87));
    vec3 H = normalize(L + V);

    float nl = dot(N, L);
    float direct = clamp((nl + 0.18) / 1.18, 0.0, 1.0);
    float facing = max(0.0, dot(N, V));
    vec3 scatter = vec3(0.030, 0.013, 0.007) * (1.0 - direct);

    vec3 color = skin.color * (0.54 + 0.40 * direct * (1.0 - contact) + 0.06 * facing) + scatter;
    float nh = max(dot(N, H), 0.0);
    float spec = 0.044 * pow(nh, 7.0) + 2.25 * skinReflection(N, V, L, skin.roughness);

    color += vec3(1.0, 0.954, 0.905) * spec * (1.0 - contact);
    color += vec3(0.79, 0.86, 0.95) * 0.80 * skinReflection(N, V, normalize(vec3(0.76, 0.25, 0.79)), skin.roughness + 0.055) * (1.0 - contact);
    color += vec3(0.045, 0.048, 0.052) * pow(max(dot(N, edgeLight()), 0.0), 3.0) * (0.55 + 0.45 * pow(1.0 - facing, 2.0));

    float fill = max(dot(N, normalize(vec3(0.59, 0.62, -0.70))), 0.0);
    color += skin.color * 0.22 * fill * fill * smoothstep(2.70, 3.24, vLocal.y) * (1.0 - smoothstep(4.24, 4.60, vLocal.y));

    // Large rear softbox reveals lumbar and posterior thigh contours when rotated.
    vec3 backLamp = normalize(vec3(-0.24, 0.86, -0.88));
    float wrap = clamp((dot(N, backLamp) + 0.13) / 1.13, 0.0, 1.0);
    float reflected = pow(max(dot(N, normalize(backLamp + V)), 0.0), 10.0);
    color += (skin.color * 0.196 * wrap + 0.050 * reflected * wrap) * smoothstep(2.54, 3.05, vLocal.y);

    return color * cavity;
  }
`;

function skinUniforms(tiles, x, y) {
  return {
    dermis: { value: dermis },
    grain: { value: grain },
    skinTiles: { value: tiles },
    skinOffset: { value: new THREE.Vector2(x, y) },
  };
}

const clothVertex = vertexShader
  .replace(
    "varying vec2 vUv;",
    `attribute float stretch;
     attribute vec3 restWale, riseWeave;
     varying vec3 yarnAxis, riseChart;
     varying float elongation;
     varying vec2 vUv;`,
  )
  .replace(
    "vUv = uv;",
    `vUv = uv;
     riseChart = riseWeave;
     elongation = stretch;
     yarnAxis = mat3(modelMatrix) * restWale;`,
  );

const torsoLight = `
  vec3 lightTorso(vec3 color, vec3 N) {
    float windowLight = dot(N, normalize(vec3(-0.92, 0.36, 0.60)));
    color *= 0.85 + 0.16 * smoothstep(-0.50, 0.67, windowLight);
    color += vec3(0.068, 0.063, 0.060) * pow(max(0.0, windowLight), 2.0);
    return color + vec3(0.036, 0.040, 0.047) * pow(max(dot(N, edgeLight()), 0.0), 4.0);
  }
`;

const skinShader =
  common +
  skinLayers +
  torsoLight +
  `
  uniform sampler2D photo;
  uniform sampler2D yarnDepth;
  uniform sampler2D yarnCoverage;
  uniform mat4 yarnLightMatrix;
  uniform float side;

  float shadowTap(vec2 uv, float surfaceDepth, float bias) {
    float gap = surfaceDepth - texture2D(yarnDepth, uv).r;
    vec2 yarn = texture2D(yarnCoverage, uv).rg;
    float contact = 1.0 - smoothstep(0.025, 0.105, gap * 8.75);
    return (yarn.x * 0.15 + yarn.y * 0.40) * contact * smoothstep(bias, bias + 0.00025, gap);
  }

  float yarnShadow(vec3 N, vec3 L) {
    vec3 lightCoord = (yarnLightMatrix * vec4(vLocal, 1.0)).xyz * 0.5 + 0.5;
    if (any(lessThan(lightCoord, vec3(0.0))) || any(greaterThan(lightCoord, vec3(1.0)))) {
      return 0.0;
    }

    float bias = 0.000075 + 0.00016 * (1.0 - max(dot(N, L), 0.0));
    float gap = max(0.0, lightCoord.z - texture2D(yarnDepth, lightCoord.xy).r);
    float stepSize = clamp(0.80 + gap * 320.0, 0.8, 6.0) / 1024.0;
    float sum = 0.0;

    for (int j = -1; j <= 1; j++) {
      for (int i = -1; i <= 1; i++) {
        vec2 offset = vec2(float(i), float(j)) * stepSize;
        float weight = (i == 0 ? 2.0 : 1.0) * (j == 0 ? 2.0 : 1.0);
        sum += weight * shadowTap(lightCoord.xy + offset, lightCoord.z, bias);
      }
    }

    return sum / 16.0;
  }

  void main() {
    vec3 baseN = normalize(vNormal);
    vec3 L = normalize(vec3(-0.73, 0.52, 0.87));
    float angle = (vUv.x - 0.5) * tau;
    float medial = side * sin(angle);
    float kneeY = side > 0.0 ? 1.608 : 1.63;
    float dy = vLocal.y - kneeY;
    float front = smoothstep(0.08, 0.83, cos(angle));

    // Diffuse warmth under the skin, feathered beyond the facets of the kneecap.
    float blushWidth = 0.67 + 0.09 * smoothstep(-0.12, 0.13, dy);
    float blush =
      exp(-pow((dy + 0.024 * medial) / 0.205, 2.0) - pow((medial - 0.055) / blushWidth, 2.0)) *
      front;
    float innerThigh = smoothstep(-0.10, 0.85, medial) * bell(vLocal.y, 2.65, 0.61);
    float backKnee = bell(dy, 0.0, 0.22) * smoothstep(0.05, 0.88, -cos(angle));
    float warmth =
      0.87 * blush + 0.20 * innerThigh + 0.15 * backKnee - 0.13 * bell(vLocal.y, 1.02, 0.39) * front;
    float golden = 0.36 + 0.28 * cos(angle - 0.85) * bell(vLocal.y, 2.22, 1.13);

    SkinLayer skin = sampleSkin(baseN, warmth, golden, 0.02 * front - 0.029 * blush);
    vec2 coord = vec2(0.5 + 0.5 * side * sin(angle), clamp((vLocal.y - 1.10) / 1.70, 0.0, 1.0));
    float detail = texture2D(photo, coord).r - 0.502;
    skin.color += 0.25 * detail * smoothstep(1.10, 1.29, vLocal.y) * (1.0 - smoothstep(2.68, 2.80, vLocal.y));

    float hollow =
      bell(vLocal.y, kneeY - 0.106, 0.087) * bell(medial, -0.47, 0.26) +
      0.72 * bell(vLocal.y, kneeY - 0.065, 0.104) * bell(medial, 0.56, 0.23);
    float highThigh = smoothstep(2.72, 3.20, vLocal.y);
    float innerContact = 0.13 * highThigh * smoothstep(0.60, 0.97, medial) * (0.58 + 0.42 * front);

    vec3 color = illuminateSkin(
      skin,
      yarnShadow(baseN, L),
      (1.0 - 0.078 * hollow * front) * (1.0 - innerContact)
    );

    if (vLocal.y > 3.48) {
      SkinLayer hip = pelvicSkin(baseN);
      color = mix(color, lightTorso(illuminateSkin(hip, 0.0, 1.0), hip.normal), smoothstep(3.48, 3.82, vLocal.y));
    }

    color *= hemLight(vLocal) * seatContact(vLocal, baseN);
    gl_FragColor = vec4(color, 1.0);
  }
`;

// Sample one rest-space weave in the visible cloth and in its projected shadow.
const silkLightPhase = { value: 0 };

const openWeave = `
  // Projected yarn mass per unit area after the loops open under load.
  float fiberRetention(float extension) {
    return 1.0 / (1.0 + 2.65 * clamp(extension, 0.0, 5.0));
  }

  uniform float patterned, denier;
  varying vec3 riseChart;
  uniform sampler2D yarnTile;
  uniform vec2 yarnRepeat;

  float openCoverage(vec2 uv) {
    float thread = texture2D(yarnTile, uv * yarnRepeat).r;
    if (riseChart.z > 0.0) {
      thread = mix(thread, texture2D(yarnTile, riseChart.xy * yarnRepeat).r, riseChart.z);
    }
    return clamp(thread * (0.86 + 0.006 * denier), 0.0, 1.0);
  }
`;

const stockingShader =
  common +
  openWeave +
  `
  varying float elongation;
  uniform float ivory, silkPhase;
  varying vec3 yarnAxis;
  uniform sampler2D integrity;

  // Elongated studio reflections follow the knit direction, even on a lifted flap.
  float stripReflection(
    vec3 L,
    vec3 V,
    vec3 N,
    vec3 wale,
    vec3 course,
    float width,
    float lengthwise
  ) {
    vec3 H = normalize(L + V);
    vec2 slope = vec2(dot(H, course) / width, dot(H, wale) / lengthwise);
    return (
      exp(-dot(slope, slope)) *
      smoothstep(-0.15, 0.30, dot(N, L)) *
      smoothstep(0.16, 0.70, dot(N, H))
    );
  }

  vec4 knitDetail(vec2 uv) {
    vec2 yarn = uv * vec2(242.0, 660.0);
    float knit =
      band(yarn.y + 0.24 * cos(tau * yarn.x)) * 0.55 +
      band(2.0 * yarn.x + abs(fract(yarn.y) - 0.5)) * 0.45;
    vec2 footprint = fwidth(yarn);
    float resolved = 1.0 - smoothstep(0.19, 0.58, max(footprint.x, footprint.y));

    float course = fract(yarn.y);
    float needle = abs(fract(yarn.x + 0.5) - 0.5);
    float yarnPath = 0.09 + 0.27 * sin(3.14159 * course);
    float filament = exp(-pow((needle - yarnPath) / 0.090, 2.0));
    float slub = (noise(vec2(uv.x * 47.0, uv.y * 1160.0)) - 0.5) * exp(-fwidth(uv.y) * 410.0);

    return vec4(knit, resolved * (filament - 0.30), slub, band(uv.x * 157.0 + 0.10 * sin(tau * uv.y * 12.0)));
  }

  void main() {
    vec3 N = normalize(vNormal);
    vec3 V = sightLine();
    float facing = abs(dot(N, V));

    vec3 damage = texture2D(integrity, vUv).rgb;
    float intact = damage.r;
    if (intact < 0.015) discard;

    // Gathered yarn is denser on the intact side of a tear; derive moving lip from openings.
    vec2 texel = vec2(1.0 / 1024.0, 1.0 / 1536.0);
    float cutL = 1.0 - smoothstep(0.045, 0.48, texture2D(integrity, vUv - vec2(2.4 * texel.x, 0.0)).g);
    float cutR = 1.0 - smoothstep(0.045, 0.48, texture2D(integrity, vUv + vec2(2.4 * texel.x, 0.0)).g);
    float cutD = 1.0 - smoothstep(0.045, 0.48, texture2D(integrity, vUv - vec2(0.0, 2.4 * texel.y)).g);
    float cutU = 1.0 - smoothstep(0.045, 0.48, texture2D(integrity, vUv + vec2(0.0, 2.4 * texel.y)).g);
    float lip = max(max(cutL, cutR), max(cutU, cutD)) * smoothstep(0.18, 0.70, damage.g);

    vec4 detail = knitDetail(vUv);
    if (riseChart.z > 0.0) {
      detail = mix(detail, knitDetail(riseChart.xy), riseChart.z);
    }
    float knit = detail.x;
    float loops = detail.y;
    float slub = detail.z;
    float wale = detail.w;

    float base = 0.246 + 0.0060 * denier;
    float density = 1.0 - pow(1.0 - base, 1.0 / max(0.20, pow(facing, 0.71)));
    float pull = clamp(elongation, 0.0, 5.0);
    float retained = fiberRetention(pull);

    density += 0.039 * knit + 0.083 * slub + 0.115 * loops;
    density = mix(density, 0.93, lip * (0.50 + 0.13 * knit));

    vec3 dye = mix(vec3(0.092, 0.091, 0.098), vec3(0.94, 0.925, 0.891), ivory);
    vec3 Nlight = faceforward(N, -V, N);

    vec3 dpdx = dFdx(vPoint);
    vec3 dpdy = dFdy(vPoint);
    vec2 du = dFdx(vUv);
    vec2 dv = dFdy(vUv);
    vec3 tangent = (du.x * dpdy - dv.x * dpdx) * sign(du.x * dv.y - du.y * dv.x);
    tangent -= Nlight * dot(tangent, Nlight);

    vec3 W = tangent / max(length(tangent), 1.0e-12);
    vec3 restAxis = yarnAxis - Nlight * dot(yarnAxis, Nlight);
    float relaxed = smoothstep(2.85, 3.12, vLocal.y) * (1.0 - smoothstep(0.03, 0.30, elongation));
    if (length(restAxis) > 0.1) {
      W = normalize(mix(W, normalize(restAxis) * (dot(restAxis, W) < 0.0 ? -1.0 : 1.0), relaxed));
    }
    vec3 T = cross(W, Nlight);

    vec3 softbox = normalize(
      mix(vec3(-0.57 + 0.29 * sin(silkPhase), 0.44, 0.96), keyLight(), inspectionLight)
    );
    vec3 rimBox = normalize(vec3(0.92, 0.24, -0.58));

    float soft = stripReflection(softbox, V, Nlight, W, T, 0.48, 0.86);
    float silk = stripReflection(softbox, V, Nlight, W, T, 0.215, 0.72);
    float rim = stripReflection(rimBox, V, Nlight, W, T, 0.24, 0.76);
    float grazing = pow(1.0 - facing, 2.3);

    vec3 C = dye * (0.75 + 0.25 * max(dot(Nlight, keyLight()), 0.0));
    C += mix(vec3(0.105, 0.10, 0.115), vec3(0.074, 0.07, 0.068), ivory) * grazing;
    C += vec3(0.053, 0.086, 0.106) * pow(max(dot(Nlight, edgeLight()), 0.0), 3.6);

    vec3 B = cross(Nlight, T);
    float litLip = (cutR - cutL) * dot(T, keyLight()) + (cutU - cutD) * dot(B, keyLight());
    C += vec3(0.074, 0.070, 0.067) * lip * clamp(litLip, -0.46, 1.0);
    C += 0.059 * loops + knit * 0.045 + slub * 0.063 + min(pull, 1.0) * vec3(0.050, 0.056, 0.055) * wale;
    C += vec3(0.023, 0.023, 0.026) * pow(1.0 - facing, 3.6);
    C += vec3(0.032, 0.049, 0.050) * min(pull, 1.4);

    if (patterned > 0.5) {
      float yarnCover = openCoverage(vUv);

      // Keep sub-millimetre thread relief stable when the fabric recedes.
      vec3 across = cross(dFdy(vPoint), Nlight);
      vec3 along = cross(Nlight, dFdx(vPoint));
      float area = dot(dFdx(vPoint), across);
      vec3 slope = (across * dFdx(yarnCover) + along * dFdy(yarnCover)) * sign(area) / max(abs(area), 1.0e-10);
      slope *= 0.0014 / max(1.0, length(slope) * 0.0035);
      vec3 fiberN = normalize(Nlight - slope);

      float fill = mix(0.013, 0.034, ivory) + (0.008 * denier) / 60.0;
      density = mix(fill, 0.97, yarnCover);
      density = mix(density, max(density, 0.70), lip * 0.48);

      C =
        mix(vec3(0.080, 0.076, 0.085), vec3(0.942, 0.925, 0.902), ivory) *
        (0.65 + 0.34 * max(dot(fiberN, keyLight()), 0.0));
      C += 0.032 * grazing + 0.032 * loops + 0.025 * knit;
    }

    // Thin the membrane and contact shadow together; surviving yarn catches the light.
    float rib = band(vUv.x * 189.0 + 0.13 * cos(tau * vUv.y * 82.0));
    if (riseChart.z > 0.0) {
      rib = mix(rib, band(riseChart.x * 189.0 + 0.13 * cos(tau * riseChart.y * 82.0)), riseChart.z);
    }
    float stretchedKnit = mix(0.53 * knit + 0.47 * rib, rib, 0.55 * smoothstep(0.65, 1.8, pull));

    float thinSheet = 1.0 - pow(1.0 - clamp(density, 0.001, 0.992), retained);
    float thinPattern = density * mix(retained, sqrt(retained), 0.40);
    density = mix(thinSheet, thinPattern, patterned);
    density += 0.094 * stretchedKnit * (1.0 - retained) * sqrt(retained) * (1.0 - patterned);
    C += 0.090 * stretchedKnit * (1.0 - retained);

    float glints = clamp(1.0 + 0.40 * knit + 0.85 * loops + 0.34 * slub, 0.52, 1.55);
    float fray = (1.0 - damage.b) * intact;
    float gloss = mix(1.0, 0.48, ivory) * (1.0 - 0.26 * patterned);

    C +=
      gloss *
      (
        (1.0 - 0.48 * smoothstep(2.77, 3.26, vLocal.y) * smoothstep(0.18, 0.80, N.z)) *
          (vec3(0.213, 0.201, 0.207) * soft + vec3(0.154, 0.147, 0.148) * silk) *
          glints +
        vec3(0.10, 0.26, 0.29) * rim
      );
    C += fray * (vec3(0.072, 0.069, 0.071) + vec3(0.24, 0.22, 0.21) * (soft + rim + 0.40 * grazing) * glints);
    C *= hemLight(vLocal) * seatContact(vLocal, N);

    gl_FragColor = vec4(C, clamp(density * intact, 0.0, 0.98));
  }
`;

function surfaceMaterial(fragmentShader, uniforms, extra = {}) {
  return new THREE.ShaderMaterial({
    vertexShader,
    fragmentShader,
    uniforms: { ...uniforms, inspectionLight },
    ...extra,
  });
}

// Sagittal landmarks specify the complete anterior and posterior contours.

// The kneecap is already included in the front contour. All layers share this profile.

const profile = [
  // height, half width, front, horizontal centre, back

  [0, 0.15, 0.095, 0.54, -0.245],
  [0.22, 0.154, 0.101, 0.538, -0.258],
  [0.48, 0.184, 0.142, 0.528, -0.273],

  [0.69, 0.228, 0.195, 0.502, -0.307],
  [0.87, 0.253, 0.222, 0.466, -0.326],
  [1.08, 0.25, 0.241, 0.422, -0.313],

  [1.37, 0.227, 0.265, 0.375, -0.258],
  [1.5, 0.224, 0.291, 0.353, -0.22],
  [1.62, 0.232, 0.311, 0.343, -0.202],

  [1.71, 0.236, 0.313, 0.345, -0.202],
  [1.83, 0.241, 0.311, 0.35, -0.212],
  [2.0, 0.26, 0.328, 0.363, -0.234],

  [2.26, 0.298, 0.367, 0.382, -0.261],
  [2.54, 0.346, 0.396, 0.401, -0.315],
  [2.79, 0.389, 0.409, 0.421, -0.39],

  [3.03, 0.424, 0.413, 0.427, -0.453],
  [3.24, 0.435, 0.41, 0.425, -0.498],
  [3.42, 0.424, 0.401, 0.422, -0.508],

  [3.65, 0.405, 0.386, 0.414, -0.468],
  [3.92, 0.38, 0.35, 0.4, -0.45],
];

// Shape-preserving Hermite slopes keep the silhouette inside neighbouring landmarks.

function curveSlopes(rows) {
  return rows.map((row, i) =>
    row.map((_, k) => {
      if (k === 0) return 0;

      const left = rows[Math.max(0, i - 1)],
        right = rows[Math.min(rows.length - 1, i + 1)];

      const h0 = row[0] - left[0],
        h1 = right[0] - row[0];

      if (!h0) return (right[k] - row[k]) / h1;

      if (!h1) return (row[k] - left[k]) / h0;

      const a = (row[k] - left[k]) / h0,
        b = (right[k] - row[k]) / h1;

      if (a * b <= 0) return 0;

      const w0 = 2 * h1 + h0,
        w1 = h1 + 2 * h0;

      return (w0 + w1) / (w0 / a + w1 / b);
    }),
  );
}

function sampleCurve(rows, slopes, y, k) {
  let i = 0;
  while (i < rows.length - 2 && y > rows[i + 1][0]) i++;

  const a = rows[i],
    b = rows[i + 1],
    h = b[0] - a[0],
    t = clamp((y - a[0]) / h, 0, 1),
    q = t * t;

  return (
    (2 * q * t - 3 * q + 1) * a[k] +
    (q * t - 2 * q + t) * h * slopes[i][k] +
    (-2 * q * t + 3 * q) * b[k] +
    (q * t - q) * h * slopes[i + 1][k]
  );
}

const slopes = curveSlopes(profile);

function sampleProfile(y, k) {
  return sampleCurve(profile, slopes, y, k);
}

const smooth = (low, high, value) => {
  const t = clamp((value - low) / (high - low), 0, 1);
  return t * t * (3 - 2 * t);
};

// In the front reference the navel and the top of the thigh gap are

// 172 pixels apart at a hip width of 295 pixels. Fit the waist around that

// landmark, keeping the lower pelvis, thigh roots and knees in place.

const navelHeight = 4.187,
  lowerAbdomenY = 4.004,
  dressCenterZ = -0.048;

// The reference frame contains about one tenth of a hip width above the

// navel. The final ring provides a small allowance at tilted camera angles.

const torsoFrameTop = navelHeight + 0.17,
  torsoMeshTop = torsoFrameTop + 0.038;

const skirtFrontWaist = navelHeight - 0.149,
  skirtSeamY = skirtFrontWaist - 0.145;

// Continuous front and back contours from the gluteal fold to the abdomen.

// The skin, garment and collision fit share these landmarks and tangents.

const torsoSections = [
  [2.86, 0.852, 0.409, -0.45],
  [2.98, 0.867, 0.411, -0.507],
  [3.12, 0.878, 0.411, -0.567],

  [3.26, 0.876, 0.41, -0.612],
  [3.39, 0.861, 0.407, -0.633],
  [3.51, 0.839, 0.407, -0.632],

  [3.65, 0.798, 0.413, -0.597],
  [3.8, 0.745, 0.427, -0.545],
  [3.92, 0.7, 0.436, -0.456],

  [4.01, 0.652, 0.432, -0.365],
  [4.115, 0.602, 0.417, -0.308],
  [navelHeight, 0.566, 0.405, -0.291],

  [4.32, 0.521, 0.389, -0.286],
  [torsoMeshTop, 0.515, 0.385, -0.29],
];

const torsoSlopes = curveSlopes(torsoSections);

function torsoSection(y) {
  return {
    width: sampleCurve(torsoSections, torsoSlopes, y, 1),
    front: sampleCurve(torsoSections, torsoSlopes, y, 2),
    back: sampleCurve(torsoSections, torsoSlopes, y, 3),
  };
}

function glutealFold(ax) {
  return 3.008 + 0.72 * (ax - 0.275) ** 2 + 0.035 * gauss(ax, 0, 0.11);
}

function pelvicSurface(y, sn, cs, section) {
  const x = section.width * sn,
    ax = Math.abs(x),
    mid = 0.5 * (section.front + section.back);

  const depth = 0.5 * (section.front - section.back);

  const front = Math.max(0, cs),
    back = Math.max(0, -cs);

  const shaped = 1 - smooth(3.8, 3.975, y);

  // Two broad volumes flow down and out from the sacrum, then turn under

  // towards the hamstrings. Their medial border fades before the lumbar curve.

  const height = glutealFold(ax);

  const seat = gauss(y, 3.38, 0.52) * smooth(height - 0.18, height + 0.14, y);

  const cheek = 0.048 * gauss(ax, 0.34, 0.32) * seat;

  const groove =
    (0.148 * gauss(y, 3.31, 0.36) + 0.041 * gauss(y, 3.65, 0.33)) *
    gauss(x, 0, 0.096 + 0.055 * smooth(3.3, 3.87, y));

  const sacrum =
    0.023 * gauss(y, 3.99, 0.24) * gauss(x, 0, 0.091) +
    0.008 * gauss(y, 3.91, 0.18) * gauss(ax, 0.245, 0.11);

  const backArc = Math.pow(back, 1 - 0.27 * shaped);

  // A shallow lower belly meets the hip along two soft oblique planes.

  const belly =
    0.03 * gauss(x, 0, 0.39) * gauss(y, 3.86, 0.33) +
    0.012 * gauss(x, 0, 0.3) * gauss(y, 3.54, 0.25);

  const iliac = 0.023 * gauss(ax, 0.55, 0.155) * gauss(y, 4.0, 0.25);

  return new THREE.Vector3(
    x,
    y,
    mid +
      depth * (front - backArc) +
      shaped * ((groove + sacrum - cheek) * back + (belly + iliac) * front),
  );
}

// Exterior thigh charts turn into the left and right halves of the pelvis.

// The interior sector of each tube ends at the seam of the common saddle.

const mergedPelvis = 3.68;

const legColumns = 128,
  legRows = 140;

const saddleStartRow = Math.round((3.18 / torsoHeight) * legRows),
  saddleEndRow = Math.ceil((3.42 / torsoHeight) * legRows);

const weldedHeight = (saddleEndRow * torsoHeight) / legRows;

function halfPelvis(y, side, s, c) {
  const section = torsoSection(y),
    theta = Math.atan2(c, side * s);

  if (Math.abs(theta) <= 0.75 * Math.PI + 1e-8) {
    const phi = (theta * 2) / 3;
    return pelvicSurface(y, side * Math.cos(phi), Math.sin(phi), section);
  }

  const z = pelvicSurface(y, 0, -1, section).z;

  const anterior = pelvicSurface(y, 0, 1, section).z;

  return new THREE.Vector3(
    0,
    y,
    z + (anterior - z) * clamp(0.5 + c / Math.SQRT2, 0, 1),
  );
}

const gauss = (x, c, w) => Math.exp(-Math.pow((x - c) / w, 2));

function stanceHeight(y, side) {
  return side < 0 ? 0.018 * (1 - smooth(2.76, 3.19, y)) : 0;
}

// Rest-space inguinal crease. Follow the curved junction from the inner

// thigh toward the iliac crest and die away before the lateral silhouette.

function inguinalRecess(x, y) {
  const ax = Math.abs(x),
    height = 3.14 + 1.34 * ax - 0.52 * ax * ax;

  const reach = smooth(0.042, 0.17, ax) * (1 - smooth(0.53, 0.76, ax));

  const width = 0.08 + 0.044 * ax;

  return 0.048 * reach * gauss(y, height, width) * (1 - smooth(3.83, 3.916, y));
}

// Inner-thigh sections from the front and rear views. The adductors

// come closest below the gusset. Behind it the seat wraps further inward.

const thighArch = [
  [2.48, 0.082, 0.177, 0.175],
  [2.7, 0.057, 0.153, 0.146],
  [2.87, 0.045, 0.137, 0.122],

  [2.99, 0.044, 0.124, 0.096],
  [3.09, 0.048, 0.111, 0.068],
  [3.145, 0.054, 0.103, 0.049],

  [3.185, 0.055, 0.091, 0.037],
  [3.23, 0.045, 0.078, 0.033],
  [3.27, 0.031, 0.066, 0.027],

  [3.32, 0.016, 0.049, 0.02],
  [3.37, 0.005, 0.029, 0.013],
  [3.42, 0, 0, 0],
];

const archSlopes = curveSlopes(thighArch);

function adductorWidth(y, medial, c) {
  const gap = sampleCurve(thighArch, archSlopes, y, 1);

  const rail = sampleCurve(thighArch, archSlopes, y, c >= 0 ? 2 : 3);

  const q = (1 - medial) / (1 - Math.SQRT1_2);

  return gap + (rail - gap) * q + 0.075 * Math.max(0, q - 1) ** 2;
}

function legCenter(y, side) {
  const bend = gauss(y, 1.6, 0.7);

  // In the unloaded pose the knee tracks over the foot, under its own hip.

  const support =
    0.407 +
    0.063 * (1 - smooth(0.32, 1.64, y)) -
    0.044 * gauss(y, 1.63, 0.56) +
    0.022 * smooth(2.1, 3.23, y);

  return {
    x: side * support + (side < 0 ? 0.009 * bend : 0),

    z:
      0.5 * (sampleProfile(y, 2) + sampleProfile(y, 4)) +
      (side < 0 ? -0.085 + 0.01 * bend : 0.018) * (1 - smooth(2.53, 3.09, y)),
  };
}

function halfDepth(y) {
  return 0.5 * (sampleProfile(y, 2) - sampleProfile(y, 4));
}

function thighSurface(u, v, side) {
  const y = v * torsoHeight,
    a = (u - 0.5) * TAU,
    s = Math.sin(a),
    c = Math.cos(a),
    medial = -s * side;

  const rx = sampleProfile(y, 1),
    rz = halfDepth(y),
    center = legCenter(y, side);

  // Shape the surfaces beside the patella, preserving the measured centre silhouette.

  const anterior = Math.max(0, c),
    posterior = Math.max(0, -c);

  const joint = side < 0 ? 1.59 : 1.63;

  // A broad superior face narrows to the inferior pole. Hollowing its flanks

  // defines the bone in three-quarter view with only a small silhouette change.

  const height = (y - joint) / 0.147;

  const halfFace = 0.32 + 0.18 * clamp((height + 1) * 0.5, 0, 1);

  const capRadius = Math.hypot(
    (medial - 0.055) / halfFace,
    height + 0.074 * medial,
  );

  const facet = 0.023 * Math.exp(-Math.pow(capRadius, 2.65));

  const recess =
    0.023 * gauss(y, joint - 0.1, 0.1) * gauss(medial, -0.5, 0.25) +
    0.015 * gauss(y, joint - 0.05, 0.12) * gauss(medial, 0.56, 0.22) +
    0.007 * gauss(y, joint - 0.15, 0.065) * gauss(medial, 0.12, 0.36);

  const quad = 0.032 * gauss(y, joint + 0.24, 0.18) * gauss(medial, 0.58, 0.34);

  const tibialRidge =
    0.008 * gauss(y, joint - 0.245, 0.145) * gauss(medial, 0.065, 0.24);

  const thighPlane = 0.014 * gauss(y, 2.39, 0.39) * gauss(medial, -0.25, 0.44);

  const tendon = 0.01 * gauss(y, 1.44, 0.17) * s * s;

  const calfHeads =
    0.026 * gauss(y, 0.97, 0.24) * gauss(medial, 0.44, 0.27) +
    0.016 * gauss(y, 1.05, 0.23) * gauss(medial, -0.4, 0.27);

  const hamstrings =
    0.016 *
    gauss(y, joint + 0.1, 0.25) *
    (gauss(medial, -0.58, 0.21) + 0.78 * gauss(medial, 0.58, 0.19));

  const popliteal =
    0.02 *
    gauss(y, joint - 0.025 + 0.024 * medial, 0.15) *
    gauss(medial, 0.03, 0.58);

  const calf =
    0.022 * gauss(y, 0.87, 0.3) * Math.max(0, medial) +
    0.014 * gauss(y, 1.07, 0.24) * Math.max(0, -medial);

  const condyle =
    (0.01 + 0.005 * medial) * gauss(y, joint + 0.02, 0.13) * medial * medial;

  const point = new THREE.Vector3(
    center.x + (rx + calf + condyle) * s,
    y + stanceHeight(y, side),

    center.z +
      rz * c +
      (facet + quad + tibialRidge + thighPlane - recess - tendon) * anterior +
      (popliteal - hamstrings - calfHeads) * posterior,
  );

  if (y > 2.86) {
    const upper = halfPelvis(y, side, s, c);

    const blend = smooth(2.86, mergedPelvis, y);

    // The medial wall first joins at the saddle between the thighs. The

    // anterior and posterior ends of that join rise into the pelvis.

    const saddle =
      3.255 +
      0.016 * Math.min(1, Math.abs(c) / Math.SQRT1_2) -
      (0.036 + 0.033 * posterior) *
        smooth(0.5, 0.71, medial) *
        smooth(0.12, 0.65, Math.abs(c));

    const medialJoin =
      smooth(saddle - 0.139, saddle, y) * smooth(0.51, 0.705, medial);

    point.y += (y - point.y) * medialJoin;

    point.x += (upper.x - point.x) * blend;

    const toSeat = smooth(2.87, 3.44, y),
      toBelly = smooth(2.86, 3.57, y);

    const depthBlend = THREE.MathUtils.lerp(toBelly, toSeat, posterior);

    point.z +=
      (upper.z - point.z) * (depthBlend + (1 - depthBlend) * medialJoin);

    // The underside turns forward into the back of the thigh, rounding off

    // laterally before the gluteal fold reaches the silhouette.

    point.z -= 0.023 * gauss(y, 3.16, 0.161) * posterior;

    // The upper quadriceps forms a single broad plane beneath the inguinal line.

    const upperVolume = smooth(2.74, 3.14, y) * (1 - smooth(3.31, 3.67, y));

    point.z += 0.009 * upperVolume * gauss(medial, 0.1, 0.82) * anterior;

    if (y < 3.918) {
      const front = smooth(0.015, 0.24, point.z);

      const apron = 0.018 * gauss(point.x, 0, 0.29) * gauss(y, 3.64, 0.21);

      const underturn =
        0.029 * gauss(point.x, 0, 0.23) * gauss(y, 3.255, 0.119);

      point.z +=
        front * (0.62 * apron - underturn) * (1 - smooth(3.81, 3.916, y));
    }
  }

  if (medial > 0.42 && y > 2.48 && y < mergedPelvis) {
    const influence =
      smooth(2.48, 2.71, y) * smooth(0.42, Math.SQRT1_2 - 1e-8, medial);

    const inner = side * adductorWidth(y, medial, c);

    const upperX = halfPelvis(y, side, s, c).x;

    const target = THREE.MathUtils.lerp(
      inner,
      upperX,
      smooth(3.27, weldedHeight, y),
    );

    point.x += influence * (target - point.x);
  }

  if (y > 2.96 && y < 3.62) {
    // Recess the junction behind the adductors in front and the rounded seat

    // in back. The outer hip and the sagittal side silhouette stay on their rails.

    const turn = smooth(2.96, 3.13, y) * (1 - smooth(3.15, 3.61, y));

    const inner = gauss(point.x, 0, 0.19);

    point.z -= (point.z + 0.034) * turn * inner * 0.33;
  }

  return point;
}

const saddleAngle = 0.75 * Math.PI;

// The leg opening is a single periodic spline. Sharing the endpoint slopes

// lets the lower front roll under and up the back without a crease at either join.

const legOpening = [
  [-180, 3.154],
  [-163, 3.158],
  [-151, 3.168],
  [-142, 3.186],
  [-135, 3.211],

  [-132.5, 3.244],
  [-132.36, 3.32],
  [-131.75, 3.428],
  [-131.3, 3.485],
  [-130.25, 3.532],
  [-128.7, 3.57],

  [-125.3, 3.64],
  [-120.5, 3.7],
  [-114.5, 3.75],
  [-103.8, 3.8],
  [-90, 3.84],
  [-76.6, 3.86],

  [-48, 3.881],
  [-22, 3.887],
  [0, 3.879],
  [24, 3.862],
  [42.5, 3.838],
  [53.6, 3.8],

  [70.1, 3.75],
  [83, 3.7],
  [93.8, 3.64],
  [105.3, 3.55],
  [115, 3.44],
  [120.2, 3.345],

  [123.9, 3.29],
  [128, 3.245],
  [135, 3.211],
  [143, 3.178],
  [154, 3.162],
  [168, 3.155],
  [180, 3.154],
];

const openingSlopes = curveSlopes(legOpening);

openingSlopes[0][1] = openingSlopes.at(-1)[1] = 0;

function cutHeight(theta) {
  return sampleCurve(
    legOpening,
    openingSlopes,
    THREE.MathUtils.radToDeg(Math.atan2(Math.sin(theta), Math.cos(theta))),
    1,
  );
}

function saddleFloor(f) {
  return cutHeight(saddleAngle + (TAU - 2 * saddleAngle) * f);
}

// One grid course follows the actual U-shaped join. This allows the

// invisible medial faces above it to be removed with an exact shared edge.

const saddleCourse = (saddleStartRow * torsoHeight) / legRows;

function courseOffset(theta) {
  const angle = Math.abs(theta),
    end = Math.sign(theta) * saddleAngle;

  return (
    smooth(saddleAngle - 0.3, saddleAngle, angle) *
    (cutHeight(angle < saddleAngle ? end : theta) - saddleCourse)
  );
}

function courseHeight(h, offset) {
  return h + offset * (1 - smooth(0, 0.19, Math.abs(h - saddleCourse)));
}

function courseAtHeight(y, offset) {
  if (!offset || Math.abs(y - saddleCourse) >= 0.19) return y / torsoHeight;

  let h = y;

  for (let i = 0; i < 5; i++) h += y - courseHeight(h, offset);

  return h / torsoHeight;
}

function legAzimuth(u, side) {
  const a = (u - 0.5) * TAU;
  return Math.atan2(Math.cos(a), side * Math.sin(a));
}

// Fair the junction in sagittal sections. A ray from inside the pelvis

// meets the old construction rail once; its offset to an elliptic arc

// gives a shared displacement for the skin, hosiery and sewing surface.

// Carry it into neighbouring vertices so the flanks keep their volume.

const archCenterY = 3.55,
  archCenterZ = -0.035,
  archSamples = 256;

const archOffsets = (() => {
  const contour = [];

  function record(theta, y) {
    const u = 0.5 + Math.atan2(Math.cos(theta), Math.sin(theta)) / TAU;

    const p = thighSurface(u, y / torsoHeight, 1),
      z = p.z - archCenterZ,
      h = archCenterY - p.y;

    contour.push([Math.atan2(z, h), Math.hypot(z, h)]);
  }

  for (let i = 0; i <= 80; i++)
    record(-saddleAngle, THREE.MathUtils.lerp(3.63, saddleFloor(1), i / 80));

  for (let i = 1; i <= 160; i++) {
    const f = 1 - i / 160;
    record(saddleAngle + (TAU - 2 * saddleAngle) * f, saddleFloor(f));
  }

  for (let i = 1; i <= 80; i++)
    record(saddleAngle, THREE.MathUtils.lerp(saddleFloor(0), 3.63, i / 80));

  const offsets = new Float64Array(archSamples + 1);

  let k = 0;

  for (let i = 0; i <= archSamples; i++) {
    const a = Math.PI * (i / archSamples - 0.5);

    while (k < contour.length - 2 && a > contour[k + 1][0]) k++;

    const l = contour[k],
      r = contour[k + 1];

    const old = THREE.MathUtils.lerp(
      l[1],
      r[1],
      clamp((a - l[0]) / (r[0] - l[0]), 0, 1),
    );

    const depth = a >= 0 ? 0.454 : 0.496;

    const radius = 1 / Math.hypot(Math.cos(a) / 0.396, Math.sin(a) / depth);

    offsets[i] = radius - old;
  }

  return offsets;
})();

// Posterior cross-sections registered to the waist, widest hip and thigh

// root in the reference. The first two depths describe the lateral seat

// and how far it turns in at the centre. All values are in model space.

const seatSections = [
  [2.94, 0.441, 0.214, 0.159],
  [3.0, 0.456, 0.236, 0.156],
  [3.065, 0.508, 0.267, 0.151],
  [3.16, 0.568, 0.279, 0.146],

  [3.28, 0.62, 0.242, 0.136],
  [3.4, 0.65, 0.202, 0.123],
  [3.47, 0.654, 0.18, 0.119],

  [3.56, 0.644, 0.152, 0.122],
  [3.68, 0.605, 0.112, 0.133],
  [3.81, 0.536, 0.078, 0.148],

  [3.92, 0.476, 0.052, 0.159],
];

const seatSlopes = curveSlopes(seatSections);

function legPoint(u, v, side, gap = 0) {
  const point = thighSurface(u, v, side),
    y = v * torsoHeight;

  if (Math.abs(point.x) < 0.33 && y > 2.96 && y < archCenterY) {
    const h = archCenterY - point.y,
      z = point.z - archCenterZ,
      r = Math.hypot(h, z);

    const coord = clamp(
      (Math.atan2(z, h) / Math.PI + 0.5) * archSamples,
      0,
      archSamples - 0.00001,
    );

    const i = Math.floor(coord),
      offset = THREE.MathUtils.lerp(
        archOffsets[i],
        archOffsets[i + 1],
        coord - i,
      );

    const influence =
      (1 - smooth(0.085, 0.33, Math.abs(point.x))) *
      smooth(2.96, 3.12, y) *
      (1 - smooth(3.43, archCenterY, y));

    point.y -= (offset * influence * h) / r;
    point.z += (offset * influence * z) / r;
  }

  if (y > 2.94 && y < torsoHeight) {
    const cosine = Math.cos((u - 0.5) * TAU),
      ax = Math.abs(point.x),
      h = point.y;

    // Fair the anterior junction between the gently convex lower abdomen

    // and the adductor belly before cutting the shallow oblique crease.

    const front =
      smooth(0.2, 0.68, cosine) *
      smooth(0.043, 0.12, ax) *
      (1 - smooth(0.34, 0.55, ax)) *
      smooth(3.04, 3.18, h) *
      (1 - smooth(3.38, 3.6, h));

    if (front > 0) {
      const center = legCenter(y, side),
        dx = (point.x - center.x) / sampleProfile(y, 1),
        dh = (h - archCenterY) / 0.396;

      const thigh =
        center.z + halfDepth(y) * Math.sqrt(Math.max(0, 1 - dx * dx));

      const belly =
        archCenterZ +
        0.454 * Math.sqrt(Math.max(0, 1 - dh * dh)) -
        0.13 * ax * ax;

      const overlap = Math.max(0, 0.072 - Math.abs(thigh - belly));

      const skin = Math.max(thigh, belly) + (overlap * overlap) / (4 * 0.072);

      point.z += 0.82 * front * (skin - point.z);
    }

    point.z -= smooth(0.045, 0.27, point.z) * inguinalRecess(point.x, h);

    // The rounded medial saddle already describes the turn underneath.

    // Introduce the posterior volume towards its flanks and above that turn.

    const underSeam =
      (1 - smooth(0.06, 0.205, ax)) * (1 - smooth(3.28, 3.5, h));

    const rear =
      (1 - underSeam) *
      smooth(0.23, 0.68, -cosine) *
      smooth(2.99, 3.19, h) *
      (1 - smooth(3.79, torsoHeight, h)) *
      (1 - smooth(0.47, 0.69, ax));

    if (rear > 0) {
      const sectionY =
        h - (glutealFold(ax) - 3.008) * (1 - smooth(3.18, 3.49, h));

      const peak = sampleCurve(seatSections, seatSlopes, sectionY, 1),
        inset = sampleCurve(seatSections, seatSlopes, sectionY, 2);

      const breadth = sampleCurve(seatSections, seatSlopes, sectionY, 3);

      const medial =
        0.6 * Math.exp(-Math.pow(ax / (0.64 * breadth), 1.55)) +
        0.4 * Math.max(0, 1 - ax / 0.33) ** 2;

      const target = -peak + inset * medial + 0.91 * Math.max(0, ax - 0.3) ** 2;

      point.z += rear * (target - point.z);
    }
  }

  if (y > 2.84 && y < 3.42 && point.z < -0.12) {
    // The lower border of each rounded seat is lowest over the upper

    // hamstring. It rises towards the inner crease and fades at the outer hip.

    const ax = Math.abs(point.x),
      foldY = glutealFold(ax);

    const span = smooth(0.004, 0.08, ax) * (1 - smooth(0.44, 0.72, ax));

    const back = smooth(0.18, 0.76, -Math.cos((u - 0.5) * TAU));

    const turn =
      0.016 * gauss(point.y, foldY - 0.007, 0.05) -
      0.009 * gauss(point.y, foldY + 0.095, 0.112);

    point.z +=
      span * back * turn * smooth(2.84, 2.96, y) * (1 - smooth(3.23, 3.42, y));
  }

  if (gap) {
    const center = legCenter(y, side),
      medial = -Math.sin((u - 0.5) * TAU) * side;

    const sewn = Math.max(
      smooth(3.18, mergedPelvis, y),
      smooth(3.03, 3.31, y) * smooth(0.7, 0.96, medial),
    );

    const dx = point.x - center.x * (1 - sewn),
      dz = point.z - center.z,
      r = Math.hypot(dx, dz) || 1;

    point.x += (gap * dx) / r;
    point.z += (gap * dz) / r;
  }

  return point;
}

// Collisions are queried at a world-height slice; the curved sewn courses

// cross that plane at slightly different parameter heights on each flank.

function legSectionPoint(u, y, side, gap = 0) {
  let h = clamp(y - stanceHeight(y, side), 0, torsoHeight),
    p = legPoint(u, h / torsoHeight, side, gap);

  for (let i = 0; i < 6 && Math.abs(y - p.y) > 0.0001; i++) {
    const next = clamp(h + y - p.y, 0, torsoHeight);

    if (next === h) break;

    h = next;
    p = legPoint(u, h / torsoHeight, side, gap);
  }

  return p;
}

function closeNormalSeam(geometry, columns, rows) {
  const normals = geometry.attributes.normal;

  for (let j = 0; j <= rows; j++) {
    const i = j * (columns + 1),
      k = i + columns;

    const x = normals.getX(i) + normals.getX(k),
      y = normals.getY(i) + normals.getY(k),
      z = normals.getZ(i) + normals.getZ(k);

    const inv = 1 / Math.max(1e-8, Math.hypot(x, y, z));

    normals.setXYZ(i, x * inv, y * inv, z * inv);
    normals.setXYZ(k, x * inv, y * inv, z * inv);
  }

  if (geometry.userData.legSide) {
    const cols =
      geometry.userData.legSide > 0
        ? [columns / 8, (3 * columns) / 8]
        : [(5 * columns) / 8, (7 * columns) / 8];

    for (let j = saddleEndRow; j <= rows; j++)
      for (const col of cols) {
        const i = j * (columns + 1) + col,
          y = normals.getY(i),
          z = normals.getZ(i),
          n = Math.hypot(y, z) || 1;

        normals.setXYZ(i, 0, y / n, z / n);
      }
  }

  normals.needsUpdate = true;
}

function grid(U, V, point, side = 0) {
  const positions = [],
    uv = [],
    indices = [];

  for (let j = 0; j <= V; j++)
    for (let i = 0; i <= U; i++) {
      const p = point(i / U, j / V);
      positions.push(p.x, p.y, p.z);
      uv.push(i / U, j / V);
    }

  for (let j = 0; j < V; j++)
    for (let i = 0; i < U; i++) {
      const a = j * (U + 1) + i,
        b = a + U + 1;

      if (
        side &&
        j >= saddleStartRow &&
        side * Math.sin(((i + 0.5) / U - 0.5) * TAU) < -Math.SQRT1_2
      )
        continue;

      indices.push(a, a + 1, b + 1, a, b + 1, b);
    }

  const geometry = new THREE.BufferGeometry();

  geometry.setAttribute(
    "position",
    new THREE.Float32BufferAttribute(positions, 3),
  );
  geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));

  geometry.userData.legSide = side;
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  closeNormalSeam(geometry, U, V);
  geometry.computeBoundingSphere();
  return geometry;
}

function briefWaist(theta) {
  const f = Math.sin((clamp(theta, -0.75 * Math.PI, 0.75 * Math.PI) * 2) / 3);

  const front = Math.max(f, 0),
    back = Math.max(-f, 0);

  return (
    3.914 -
    0.302 * front * front -
    0.092 * back ** 3 +
    0.015 * (4 * back * back * (1 - back * back))
  );
}

const tightsTop = skirtFrontWaist - 0.023;

function riseHeight(h) {
  return h + (tightsTop - torsoHeight) * smooth(3.49, torsoHeight, h);
}

function tightsForm(theta, side, y) {
  if (y <= torsoHeight) return saddleRail(theta, side, y);

  const phi = (clamp(theta, -saddleAngle, saddleAngle) * 2) / 3;

  return pelvicSurface(y, side * Math.cos(phi), Math.sin(phi), torsoSection(y));
}

function tightsSupport(theta, side, y) {
  const p = tightsForm(theta, side, y);

  const across = tightsForm(theta + 0.002, side, y).sub(
    tightsForm(theta - 0.002, side, y),
  );

  const up = tightsForm(theta, side, y + 0.001).sub(
    tightsForm(theta, side, y - 0.001),
  );

  const normal = across.cross(up).multiplyScalar(-side).normalize();

  // At the bifurcation the compressed legs turn away from one another,

  // whereas the elastic outer knit has a shared, rounded anterior/rear face.

  const medial = -Math.cos(theta),
    ax = Math.abs(p.x);

  const seam =
    smooth(0.48, Math.SQRT1_2, medial) *
    smooth(cutHeight(theta) - 0.1, cutHeight(theta), y);

  if (seam > 0 && y < weldedHeight + 0.05) {
    const [ny, nz] = saddleNormal(theta, y);

    normal.lerp(new THREE.Vector3(0, ny, nz), seam * 0.87).normalize();
  }

  normal.x *= smooth(0.0001, 0.073, ax);
  normal.normalize();

  const anterior =
    smooth(0.06, 0.29, p.z) *
    (1 - smooth(0.46, 0.68, ax)) *
    smooth(2.97, 3.17, p.y);

  // A stretched sheet bridges the diagonal hip crease on both sides of

  // the binding. Offsetting along the steep skin normal here folds the

  // sheet back towards itself when seen from the opposite three-quarter view.

  normal.lerp(new THREE.Vector3(0, 0, 1), 0.82 * anterior).normalize();

  const overBrief =
    smooth(-0.16, 0.012, y - cutHeight(theta)) *
    (1 - smooth(-0.02, 0.075, y - briefWaist(theta)));

  p.addScaledVector(normal, 0.004 + 0.019 * overBrief);

  // Allow the fine knit to span embroidery and the shallow depressions

  // beneath it without embossing every edge of the opaque inner garment.

  p.z +=
    anterior * inguinalRecess(p.x, p.y) -
    overBrief *
      0.039 *
      gauss(p.x, 0, 0.13) *
      gauss(p.y, 3.48, 0.3) *
      smooth(0.17, 0.43, -p.z);

  return p;
}

// Knit a structured strip across each half of the rise. Every transverse

// course has a single station on the front-to-back arc; even where the

// arch narrows to zero, adjacent triangles cannot fold back over that arc.

function tightsGeometry(U, V, side) {
  const stride = U + 1;

  const g = grid(
    U,
    V,
    (u, v) => {
      const theta = legAzimuth(u, side),
        y = riseHeight(courseHeight(v * torsoHeight, courseOffset(theta)));

      if (y < 2.94) return legPoint(u, y / torsoHeight, side, 0.004);

      if (
        Math.abs(theta) > saddleAngle + 0.00001 &&
        v * V > saddleStartRow + 0.001
      )
        return new THREE.Vector3();

      return tightsSupport(theta, side, y);
    },
    side,
  );

  const { position, uv } = g.attributes,
    indices = Array.from(g.index.array),
    stations = [];

  function station(theta, row) {
    const u = 0.5 + Math.atan2(side * Math.cos(theta), Math.sin(theta)) / TAU,
      col = Math.round(U * u);

    const h = courseHeight(
      (row * torsoHeight) / V,
      courseOffset(legAzimuth(col / U, side)),
    );

    stations.push({
      edge: row * stride + col,
      u: col / U,
      v: row / V,
      section: saddleSection(theta, riseHeight(h)),
    });
  }

  for (let j = saddleEndRow; j > saddleStartRow; j--) station(saddleAngle, j);

  for (let i = 0; i <= U / 4; i++)
    station(
      saddleAngle + ((TAU - 2 * saddleAngle) * i) / (U / 4),
      saddleStartRow,
    );

  for (let j = saddleStartRow + 1; j <= saddleEndRow; j++)
    station(-saddleAngle, j);

  const bands = 8,
    spareColumns = U / 4 - 1,
    frontCol = Math.round(stations[0].u * U);

  let previous = stations.map((s) => s.edge),
    slot = 0;

  for (let k = 1; k <= bands; k++) {
    const f = k / bands,
      row = [];

    for (let j = 0; j < stations.length; j++) {
      const s = stations[j],
        col = frontCol - side * (1 + (slot % spareColumns));

      const id =
        (saddleStartRow + 1 + Math.floor(slot / spareColumns)) * stride + col;
      slot++;

      const p = new THREE.Vector3().fromBufferAttribute(position, s.edge);

      const bend = 0.2 * s.section.bow * f * (2 - f);

      p.x *= 1 - f;
      p.y += s.section.ny * bend;
      p.z += s.section.nz * bend;

      position.setXYZ(id, p.x, p.y, p.z);

      const seamU = THREE.MathUtils.lerp(
        stations[0].u,
        stations.at(-1).u,
        j / (stations.length - 1),
      );

      uv.setXY(
        id,
        THREE.MathUtils.lerp(s.u, seamU, f),
        THREE.MathUtils.lerp(s.v, 1, f),
      );

      row.push(id);

      if (j) {
        const a = previous[j - 1],
          b = previous[j],
          c = row[j - 1],
          d = id;

        if (side > 0) indices.push(a, c, b, b, c, d);
        else indices.push(a, b, c, b, d, c);
      }
    }

    previous = row;
  }

  g.setIndex(indices);
  g.computeVertexNormals();
  closeNormalSeam(g, U, V);
  g.computeBoundingSphere();

  return g;
}

function createLeg(side) {
  const U = legColumns,
    V = legRows;

  const offsets = Array.from({ length: U + 1 }, (_, i) =>
    courseOffset(legAzimuth(i / U, side)),
  );

  const at = (u, v) =>
    courseHeight(v * torsoHeight, offsets[Math.round(u * U)]);

  // Leg skin mesh (uses skinShader + photo/grain/dermis textures)
  const skin = new THREE.Mesh(
    grid(U, V, (u, v) => legPoint(u, at(u, v) / torsoHeight, side), side),
    surfaceMaterial(skinShader, {
      ...skinUniforms(3, side < 0 ? 0.23 : 0.78, side < 0 ? 0.64 : 0.17),
      edgeTexture: { value: edgeTexture },
      photo: { value: photo },
      side: { value: side < 0 ? 1 : -1 },
    }),
  );
  skin.name = side < 0 ? "LeftLegSkin" : "RightLegSkin";

  body.add(skin);

  const mask = document.createElement("canvas");
  mask.width = 1024;
  mask.height = 1536;

  const pen = mask.getContext("2d", { willReadFrequently: true });
  pen.fillStyle = "white";
  pen.fillRect(0, 0, mask.width, mask.height);

  const texture = new THREE.CanvasTexture(mask);
  texture.wrapS = THREE.RepeatWrapping;
  texture.anisotropy = Math.min(renderer.capabilities.getMaxAnisotropy(), 4);

  const uniforms = {
    edgeTexture: { value: edgeTexture },
    integrity: { value: texture },
    ivory: { value: 0 },
    silkPhase: silkLightPhase,
    patterned: { value: 0 },

    yarnTile: { value: wardrobe.stockings[2].map },
    yarnRepeat: { value: new THREE.Vector2(1, 1) },
    denier: { value: fabric.denier },
  };

  const mat = surfaceMaterial(stockingShader, uniforms, {
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    forceSinglePass: false,
  });

  const geometry = tightsGeometry(U, V, side);

  const restWale = new Float32Array(geometry.attributes.position.count * 3);

  const verts = geometry.attributes.position,
    lo = new THREE.Vector3(),
    hi = new THREE.Vector3();

  for (let j = 0; j <= V; j++)
    for (let i = 0; i <= U; i++) {
      lo.fromBufferAttribute(verts, Math.max(0, j - 1) * (U + 1) + i);

      hi.fromBufferAttribute(verts, Math.min(V, j + 1) * (U + 1) + i);

      hi.sub(lo)
        .normalize()
        .toArray(restWale, 3 * (j * (U + 1) + i));
    }

  geometry.setAttribute("restWale", new THREE.BufferAttribute(restWale, 3));

  mat.vertexShader = clothVertex;

  geometry.setAttribute(
    "stretch",
    new THREE.BufferAttribute(new Float32Array((U + 1) * (V + 1)), 1),
  );

  // Simulated knit stocking mesh (uses stockingShader + procedural yarnTile & integrity mask)
  const cloth = new THREE.Mesh(geometry, mat);
  cloth.name = side < 0 ? "LeftStockingCloth" : "RightStockingCloth";
  cloth.frustumCulled = false;
  cloth.renderOrder = side < 0 ? 1 : 2;
  body.add(cloth);

  const leg = {
    U,
    V,
    cloth,
    skin,
    side,
    uniforms,
    mask,
    pen,
    texture,
    rest: geometry.attributes.position.array.slice(),
    baseSkin: skin.geometry.attributes.position.array.slice(),
    baseCloth: geometry.attributes.position.array.slice(),
    holes: [],
  };

  cloth.userData.leg = leg;
  return leg;
}

const legs = [createLeg(-1), createLeg(1)];

// The rise is sewn from two UV charts. Coincident corners represent a single

// physical stitch, including the ends of the strip under the pelvis.

const riseStitches = (() => {
  const byPosition = new Map(),
    stitches = [];

  for (const leg of legs) {
    const g = leg.cloth.geometry,
      p = g.attributes.position,
      faces = g.index.array;

    const lookup = new Int32Array(p.count).fill(-1);
    leg.riseIds = lookup;

    function stitch(i) {
      if (p.getY(i) < 2.0) return -1;

      if (lookup[i] >= 0) return lookup[i];

      const key = [p.getX(i), p.getY(i), p.getZ(i)]
        .map((x) => Math.round(x * 1e5))
        .join(",");

      let id = byPosition.get(key);

      if (id === undefined) {
        id = stitches.length;
        byPosition.set(key, id);
        stitches.push({ copies: [], adjacent: new Set() });
      }

      stitches[id].copies.push({ leg, index: i });
      lookup[i] = id;
      return id;
    }

    for (let f = 0; f < faces.length; f += 3) {
      if (p.getY(faces[f]) < 1.95) continue;

      const a = stitch(faces[f]),
        b = stitch(faces[f + 1]),
        c = stitch(faces[f + 2]);

      for (const [i, j] of [
        [a, b],
        [b, c],
        [c, a],
      ])
        if (i >= 0 && j >= 0 && i !== j) {
          stitches[i].adjacent.add(j);
          stitches[j].adjacent.add(i);
        }
    }
  }

  return stitches;
})();

const joinedStitches = riseStitches.filter((s) => s.copies.length > 1);

for (const stitch of joinedStitches) stitch.faces = [];

for (const leg of legs) {
  const g = leg.cloth.geometry,
    indices = g.index.array;

  for (let f = 0; f < indices.length; f += 3) {
    for (let k = 0; k < 3; k++) {
      const stitch = riseStitches[leg.riseIds[indices[f + k]]];

      if (stitch?.faces) stitch.faces.push({ geometry: g, face: f });
    }
  }
}

function joinKnitNormals(stitches) {
  for (const { copies, faces } of stitches) {
    let x = 0,
      y = 0,
      z = 0;

    for (const { geometry, face } of faces) {
      const p = geometry.attributes.position.array,
        ix = geometry.index.array,
        a = 3 * ix[face],
        b = 3 * ix[face + 1],
        c = 3 * ix[face + 2];

      const ux = p[b] - p[a],
        uy = p[b + 1] - p[a + 1],
        uz = p[b + 2] - p[a + 2];

      const vx = p[c] - p[a],
        vy = p[c + 1] - p[a + 1],
        vz = p[c + 2] - p[a + 2];

      x += uy * vz - uz * vy;
      y += uz * vx - ux * vz;
      z += ux * vy - uy * vx;
    }

    const inv = 1 / (Math.hypot(x, y, z) || 1);

    for (const { leg, index } of copies)
      leg.cloth.geometry.attributes.normal.setXYZ(
        index,
        x * inv,
        y * inv,
        z * inv,
      );
  }

  for (const leg of legs)
    leg.cloth.geometry.attributes.normal.needsUpdate = true;
}

joinKnitNormals(joinedStitches);

// Keep the yarn direction tangent to the continuous rise, including where

// the original cylindrical UV rows no longer follow the same piece of cloth.

for (const leg of legs) {
  const { position, normal, restWale } = leg.cloth.geometry.attributes;

  const chart = new Float32Array(position.count * 3);

  const bind = new THREE.Vector3(),
    axis = new THREE.Vector3(),
    n = new THREE.Vector3();

  for (let i = 0; i < position.count; i++) {
    const blend = smooth(2.96, 3.15, position.getY(i));
    if (!blend) continue;

    // A common material chart follows the sagittal arc across the underside.

    // It is independent of the UV islands used to store holes in each leg.

    const x = position.getX(i),
      y = position.getY(i),
      z = position.getZ(i);

    chart[3 * i] = 0.5 + 0.43 * x;
    chart[3 * i + 1] = 0.84 + 0.13 * Math.atan2(z + 0.055, 3.65 - y);

    chart[3 * i + 2] = blend * (1 - smooth(0.13, 0.31, Math.abs(x)));

    n.fromBufferAttribute(normal, i);
    bind.fromBufferAttribute(restWale, i);

    axis.set(0, n.z, -n.y);

    if (axis.lengthSq() < 0.05) axis.set(0, 1, 0).addScaledVector(n, -n.y);

    axis.normalize();
    if (axis.dot(bind) < 0) axis.negate();

    bind.lerp(axis, blend).normalize();
    restWale.setXYZ(i, bind.x, bind.y, bind.z);
  }

  leg.cloth.geometry.setAttribute(
    "riseWeave",
    new THREE.BufferAttribute(chart, 3),
  );
}

function abdomenAzimuth(u) {
  const signed = u * 2 - 1,
    abs = Math.abs(signed);

  return (
    Math.sign(signed) *
    (abs < 0.32
      ? (abs / 0.32) * 0.26
      : 0.26 + ((abs - 0.32) / 0.68) * (Math.PI - 0.26))
  );
}

// End on precisely the first abdominal ring, with a continuous material and no overlapping faces.

const yoke = new THREE.Mesh(
  grid(168, 22, (u, v) => {
    const y = torsoHeight + (lowerAbdomenY - torsoHeight) * v;

    const a = THREE.MathUtils.lerp((u - 0.5) * TAU, abdomenAzimuth(u), v);

    return pelvicSurface(y, Math.sin(a), Math.cos(a), torsoSection(y));
  }),
  surfaceMaterial(
    common +
      skinLayers +
      torsoLight +
      `

void main(){

 vec3 N=normalize(vNormal);

 SkinLayer skin=pelvicSkin(N);

 vec3 color=lightTorso(illuminateSkin(skin,0.,1.),skin.normal);

 if(vLocal.y>3.93){

  SkinLayer waist=sampleSkin(N,.04,.22,0.);

  color=mix(color,lightTorso(illuminateSkin(waist,0.,1.),waist.normal),smoothstep(3.93,4.00,vLocal.y));

 }

 gl_FragColor=vec4(color*hemLight(vLocal),1.);

}`,
    { ...skinUniforms(5, 0.51, 0.31), edgeTexture: { value: edgeTexture } },
  ),
);

for (let j = 0; j <= 22; j++)
  for (let i = 0; i <= 168; i++) {
    const u = i / 168,
      v = j / 22,
      a = THREE.MathUtils.lerp((u - 0.5) * TAU, abdomenAzimuth(u), v);

    yoke.geometry.attributes.uv.setX(j * 169 + i, 0.5 + a / TAU);
  }

body.add(yoke);

// Close the bifurcation between the two thigh charts with a continuous

// anterior arch, saddle and posterior join. The outer rail of each patch

// lies on the matching inner thigh; the central arc supplies the missing volume.

function saddleRail(theta, side, y) {
  const u = 0.5 + Math.atan2(side * Math.cos(theta), Math.sin(theta)) / TAU;

  return legPoint(u, y / torsoHeight, side);
}

// The transverse section of the underside arches up between the inner thighs.

function saddleCrown(theta, y, width, ny, nz) {
  const u = 0.5 + Math.atan2(Math.cos(theta), Math.sin(theta)) / TAU,
    d = 0.001;

  const across = legPoint(u + d, y / torsoHeight, 1).sub(
    legPoint(u - d, y / torsoHeight, 1),
  );

  const up = legPoint(u, (y + d) / torsoHeight, 1).sub(
    legPoint(u, (y - d) / torsoHeight, 1),
  );

  const normal = across.cross(up).normalize();

  // Match the tangent of the inner thigh at the stitch; round off the

  // steepest slopes as the patch turns underneath the pelvis.

  const slope = normal.x / Math.max(0.2, normal.y * ny + normal.z * nz);

  // The fabric bridges the two soft inner slopes. A deep V here would

  // cause the near half to occlude the far half in a three-quarter view.

  const limit =
    THREE.MathUtils.lerp(0.62, 0.24, smooth(-0.58, 0.48, nz)) +
    0.56 * gauss(nz, 0, 0.43);

  return 0.25 * width * limit * Math.tanh(slope / limit);
}

function saddleNormal(theta, y) {
  const front = Math.sin(theta) > 0 ? 1 : -1,
    angle = Math.abs(Math.atan2(Math.sin(theta), Math.cos(theta)));

  const station = (t, h) => saddleRail(t, 1, h);

  const d = 0.0015;

  let along;

  if (
    angle >= saddleAngle - 0.00001 &&
    Math.abs(y - cutHeight(theta)) < 0.0002
  ) {
    const at = (t) => station(t, cutHeight(t));

    along = at(theta + d).sub(at(theta - d));
  } else {
    along = station(theta, y - d * front).sub(station(theta, y + d * front));
  }

  const len = Math.hypot(along.y, along.z) || 1;

  return [along.z / len, -along.y / len];
}

function saddleSection(theta, y) {
  const [ny, nz] = saddleNormal(theta, y);

  const a = saddleRail(theta, -1, y),
    b = saddleRail(theta, 1, y),
    width = b.x - a.x;

  const bow = saddleCrown(theta, y, width, ny, nz);

  // The narrow front of the gusset follows a shallow central depression.

  // It fades into the belly above and into the flatter bridge underneath.

  const relief =
    0.008 *
    smooth(0.022, 0.087, width) *
    smooth(-0.17, -0.03, a.z) *
    (1 - smooth(3.29, 3.51, a.y));

  return { a, b, ny, nz, bow, relief, width };
}

function acrossSaddle(section, f) {
  const arch = 4 * f * (1 - f),
    x = (f - 0.5) * section.width;

  return arch * (section.bow - section.relief * arch * gauss(x, 0, 0.029));
}

const saddleColumns = 16,
  saddleIntervals = legColumns / 4,
  saddleSides = saddleEndRow - saddleStartRow;

const saddleRows = saddleIntervals + 2 * saddleSides;

const pelvicSaddle = (() => {
  const sections = [];

  for (let j = saddleEndRow; j > saddleStartRow; j--) {
    sections.push(
      saddleSection(
        saddleAngle,
        courseHeight((j * torsoHeight) / legRows, courseOffset(saddleAngle)),
      ),
    );
  }

  for (let j = 0; j <= saddleIntervals; j++) {
    const f = j / saddleIntervals;

    sections.push(
      saddleSection(saddleAngle + (TAU - 2 * saddleAngle) * f, saddleFloor(f)),
    );
  }

  for (let j = saddleStartRow + 1; j <= saddleEndRow; j++) {
    sections.push(
      saddleSection(
        -saddleAngle,
        courseHeight((j * torsoHeight) / legRows, courseOffset(-saddleAngle)),
      ),
    );
  }

  const g = grid(saddleColumns, saddleRows, (u, v) => {
    const s = sections[Math.round(v * (sections.length - 1))],
      p = s.a.clone().lerp(s.b, u),
      h = acrossSaddle(s, u);

    p.y += s.ny * h;
    p.z += s.nz * h;
    return p;
  });

  // Along this chart increasing v runs from the front towards the underside.

  const idx = g.index.array;

  for (let k = 0; k < idx.length; k += 3) {
    const i = idx[k + 1];
    idx[k + 1] = idx[k + 2];
    idx[k + 2] = i;
  }

  g.computeVertexNormals();

  return new THREE.Mesh(g, yoke.material);
})();

body.add(pelvicSaddle);

// Sew an opaque fitted brief from the two hip panels, centre joins and a curved gusset.

// Its lowest binding sits above the reflex joint weights. Both sides sample the same

// posed-neutral body surface used by the skin and stocking collision meshes.

const modalBriefs = (() => {
  const rows = 64,
    positions = [],
    uv = [],
    indices = [],
    sides = [],
    edgeLoops = [[], []];

  const edgeAngle = saddleAngle;

  // Equal azimuth steps leave very long diagonals in the narrow back panel.

  // Resolve each section in both angle and height along its curved boundary.

  const angles = [-edgeAngle],
    stations = legOpening.filter(([degrees]) => Math.abs(degrees) <= 135);

  for (let i = 1; i < stations.length; i++) {
    const [from, lo] = stations[i - 1],
      [to, hi] = stations[i];

    const steps = Math.ceil(
      Math.max((to - from) / 1.6, Math.abs(hi - lo) / 0.009),
    );

    for (let k = 1; k <= steps; k++)
      angles.push(
        THREE.MathUtils.degToRad(THREE.MathUtils.lerp(from, to, k / steps)),
      );
  }

  const columns = angles.length - 1;

  function vertex(point, course, binding) {
    const id = positions.length / 3;
    positions.push(point.x, point.y, point.z);
    uv.push(course, binding);
    return id;
  }

  function quad(a, b, c, d, flip) {
    if (flip) indices.push(a, d, b, a, c, d);
    else indices.push(a, b, d, a, d, c);
  }

  // Use the rendered triangles as the sewing form. Interpolate the two

  // triangles of each UV cell using exactly the same diagonal as grid().

  function fittedTriangle(geometry, U, V, u, v, ease, welded = false) {
    const col = Math.min(U - 1, Math.floor(u * U)),
      row = Math.min(V - 1, Math.floor(v * V));

    const du = u * U - col,
      dv = v * V - row,
      stride = U + 1,
      k = row * stride + col;

    const tri =
      du >= dv ? [k, k + 1, k + stride + 1] : [k, k + stride, k + stride + 1];

    const weights = [1 - Math.max(du, dv), Math.abs(du - dv), Math.min(du, dv)];

    const attrs = geometry.attributes,
      p = new THREE.Vector3(),
      n = new THREE.Vector3(),
      q = new THREE.Vector3();

    for (let i = 0; i < 3; i++) {
      p.addScaledVector(
        q.fromBufferAttribute(attrs.position, tri[i]),
        weights[i],
      );

      n.addScaledVector(
        q.fromBufferAttribute(attrs.normal, tri[i]),
        weights[i],
      );
    }

    // At a welded centre the two garment panels must share the sagittal plane.

    if (welded) n.x *= smooth(0.0001, 0.026, Math.abs(p.x));

    return p.addScaledVector(n.normalize(), ease);
  }

  function surface(theta, side, t) {
    const lower = cutHeight(theta),
      upper = briefWaist(theta);

    const y = lower + (upper - lower) * t,
      distance = Math.min(t, 1 - t) * (upper - lower);

    // Short tension folds radiate from the elastic. In the middle of the

    // panels the jersey takes its curvature directly from the sewing form.

    const arc = Math.abs(theta) / edgeAngle;

    const underBand = upper - y;

    const stress = gauss(arc, 0.73, 0.22) * smooth(0.015, 0.065, distance);

    const course =
      0.036 +
      0.235 * arc ** 2 +
      0.013 * side +
      0.013 * Math.sin(4.5 * arc + side);

    const ribs =
      gauss(underBand, course, 0.029) +
      0.41 * gauss(underBand, course + 0.07, 0.031);

    const spine = gauss(1 - arc, 0, 0.039) * smooth(0.022, 0.08, distance);

    const backSeam =
      theta < 0
        ? spine *
          (0.0018 +
            0.0009 * Math.cos(underBand * 66) * gauss(underBand, 0.17, 0.11))
        : 0;

    // The top return comes down onto bare skin above the last nylon course.

    const edgeEase =
      0.009 +
      0.0012 * gauss(distance, 0, 0.011) -
      0.0062 * gauss(underBand, 0, 0.011);

    const ease =
      edgeEase + 0.0026 * (side > 0 ? 1 : 0.73) * stress * ribs + backSeam;

    if (y <= torsoHeight) {
      const u = 0.5 + Math.atan2(side * Math.cos(theta), Math.sin(theta)) / TAU;

      const signed = Math.atan2(Math.sin(theta), Math.cos(theta));

      const leg = legs[side < 0 ? 0 : 1];

      const p = fittedTriangle(
        leg.skin.geometry,
        leg.U,
        leg.V,
        u,
        courseAtHeight(y, courseOffset(signed)),
        ease,
        true,
      );

      // The stitch line stays in contact. Between the elastics, the stretched

      // jersey spans a small part of the underlying hollow.

      p.z +=
        0.105 *
        inguinalRecess(p.x, p.y) *
        smooth(0.02, 0.24, p.z) *
        smooth(0.006, 0.055, distance);

      return p;
    }

    const a = side * (Math.PI / 2 - (theta * 2) / 3);

    const sample = (az, h) =>
      pelvicSurface(h, Math.sin(az), Math.cos(az), torsoSection(h));

    const p = sample(a, y),
      around = sample(a + 0.001, y).sub(sample(a - 0.001, y));

    const up = sample(a, y + 0.001).sub(sample(a, y - 0.001));

    return p.addScaledVector(around.cross(up).normalize(), ease);
  }

  const pos = (id) => new THREE.Vector3().fromArray(positions, id * 3);

  for (const side of [-1, 1]) {
    const panel = [];
    sides.push(panel);

    for (let j = 0; j <= rows; j++) {
      const row = [],
        t = j / rows;
      panel.push(row);

      for (let i = 0; i <= columns; i++) {
        const theta = angles[i],
          p = surface(theta, side, t);

        const h = briefWaist(theta) - cutHeight(theta);

        row.push(vertex(p, i / columns, Math.min(t, 1 - t) * h));

        if (j && i)
          quad(
            panel[j - 1][i - 1],
            panel[j - 1][i],
            row[i - 1],
            row[i],
            side > 0,
          );
      }
    }
  }

  // Sew over the same transverse arch as the body. The seam allowance

  // follows its normal at the centre and blends into the two fitted rails.

  const across = saddleColumns;

  function saddleRow(l, r, theta, y, binding) {
    const a = pos(l),
      b = pos(r),
      width = a.distanceTo(b),
      row = [l];

    let station;

    if (theta > edgeAngle) {
      station =
        saddleSides +
        (saddleIntervals * (theta - edgeAngle)) / (TAU - 2 * edgeAngle);
    } else {
      const course = courseAtHeight(y, courseOffset(theta)) * legRows;

      station =
        theta > 0
          ? saddleEndRow - course
          : saddleSides + saddleIntervals + course - saddleStartRow;
    }

    const v = clamp(station / saddleRows, 0, 1),
      active = smooth(0.0003, 0.022, width);

    const sample = (f) =>
      fittedTriangle(
        pelvicSaddle.geometry,
        saddleColumns,
        saddleRows,
        f,
        v,
        0.01,
      );

    const left = a.clone().sub(sample(0)),
      right = b.clone().sub(sample(1));

    for (let k = 1; k < across; k++) {
      const f = k / across,
        p = a.clone().lerp(b, f);

      if (active) {
        const skin = sample(f)
          .addScaledVector(left, 1 - smooth(0, 0.32, f))
          .addScaledVector(right, smooth(0.68, 1, f));

        p.lerp(skin, active);
      }

      row.push(vertex(p, f, binding + Math.min(f, 1 - f) * width));
    }

    row.push(r);
    return row;
  }

  function sew(previous, row, flip) {
    for (let k = 0; k < across; k++)
      quad(previous[k], previous[k + 1], row[k], row[k + 1], flip);
  }

  const joins = [];

  for (const col of [columns, 0]) {
    const strip = [];
    joins.push(strip);

    for (let j = 0; j <= rows; j++) {
      const l = sides[0][j][col],
        r = sides[1][j][col];

      const theta = col ? edgeAngle : -edgeAngle;

      const y = THREE.MathUtils.lerp(
        cutHeight(theta),
        briefWaist(theta),
        j / rows,
      );

      const row = saddleRow(l, r, theta, y, uv[2 * l + 1]);
      strip.push(row);

      if (j) sew(strip[j - 1], row, !col);
    }
  }

  let previous = joins[0][0];

  const underRows = 2 * saddleIntervals;

  for (let j = 1; j <= underRows; j++) {
    const f = j / underRows,
      theta = edgeAngle + (TAU - 2 * edgeAngle) * f;

    let row = joins[1][0];

    if (j < underRows) {
      const l = vertex(surface(theta, -1, 0), 0, 0),
        r = vertex(surface(theta, 1, 0), 1, 0);

      row = saddleRow(l, r, theta, saddleFloor(f), 0);

      edgeLoops[0].push([row[0], row[1]]);

      edgeLoops[1].push([row[across], row[across - 1]]);
    }

    sew(previous, row, true);
    previous = row;
  }

  const g = new THREE.BufferGeometry();

  g.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));

  g.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(indices);
  g.computeVertexNormals();

  const normals = g.attributes.normal,
    nl = new THREE.Vector3(),
    nr = new THREE.Vector3();

  // At the bifurcation the centre strip tapers to zero. Transfer its

  // tangent frame from the two neighbouring panels to avoid a pinched normal

  // where triangles of very different areas share the stitch.

  const n = new THREE.Vector3();

  for (let k = 0; k < joins.length; k++)
    for (let j = 0; j <= rows; j++) {
      const row = joins[k][j],
        col = k ? 2 : columns - 2;

      nl.fromBufferAttribute(normals, sides[0][j][col]);

      nr.fromBufferAttribute(normals, sides[1][j][col]);

      const spread = smooth(
        0.0001,
        0.072,
        pos(row[0]).distanceTo(pos(row[across])),
      );

      for (let i = 0; i <= across; i++) {
        n.copy(nl)
          .lerp(nr, 0.5 + (i / across - 0.5) * spread)
          .normalize();

        const local = new THREE.Vector3().fromBufferAttribute(normals, row[i]);

        n.lerp(local, spread).normalize();
        normals.setXYZ(row[i], n.x, n.y, n.z);
      }
    }

  // The knit spans the join as one piece. Average triangle normals by

  // area over a physical neighbourhood, including across chart seams.

  // UV rows become very narrow here and would otherwise stamp a line across

  // the curved cloth where the two charts have different vertex densities.

  const cells = new Map(),
    radius = 0.054,
    faces = g.index.array;

  const key = (x, y, z) => (x + 22) * 65536 + (y + 12) * 256 + z + 32;

  const cell = (x) => Math.floor(x / radius);

  for (let i = 0; i < faces.length; i += 3) {
    const a = pos(faces[i]),
      b = pos(faces[i + 1]),
      c = pos(faces[i + 2]);

    const center = a
      .clone()
      .add(b)
      .add(c)
      .multiplyScalar(1 / 3);

    if (Math.abs(center.x) > 0.32 || center.y > 3.66) continue;

    const normal = b.sub(a).cross(c.sub(a));

    if (normal.lengthSq() < 1e-16) continue;

    const id = key(cell(center.x), cell(center.y), cell(center.z));

    if (!cells.has(id)) cells.set(id, []);

    cells.get(id).push({ center, normal });
  }

  for (let i = 0; i < normals.count; i++) {
    const p = pos(i),
      weight =
        (1 - smooth(0.19, 0.27, Math.abs(p.x))) * (1 - smooth(3.52, 3.6, p.y));

    if (!weight) continue;

    const x = cell(p.x),
      y = cell(p.y),
      z = cell(p.z),
      mean = new THREE.Vector3();

    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (let dz = -1; dz <= 1; dz++) {
          const bin = cells.get(key(x + dx, y + dy, z + dz));
          if (!bin) continue;

          for (const face of bin) {
            const w = 1 - p.distanceToSquared(face.center) / (radius * radius);

            if (w > 0) mean.addScaledVector(face.normal, w * w);
          }
        }

    if (mean.lengthSq() > 1e-16) {
      n.fromBufferAttribute(normals, i)
        .lerp(mean.normalize(), weight)
        .normalize();
      normals.setXYZ(i, n.x, n.y, n.z);
    }
  }

  // Each opening has a turned edge with a rounded outside and an inset

  // return. The cross section is in model units, independent of panel width.

  function bind(route, width, legOpening = false) {
    const ring = [];

    for (const item of route) {
      if (
        !ring.length ||
        pos(item[0]).distanceToSquared(pos(ring.at(-1)[0])) > 1e-7
      )
        ring.push(item);
    }

    if (pos(ring.at(-1)[0]).distanceToSquared(pos(ring[0][0])) < 1e-7)
      ring.pop();

    const profile = [
      [-0.1, -0.12],
      [-0.15, 0.03],
      [-0.05, 0.19],
      [0.14, 0.26],
      [0.57, 0.21],
      [0.89, 0.13],
      [1.03, -0.05],
    ];

    const first = positions.length / 3;

    // The entire turn follows one winding. Near a vertical leg opening the

    // next grid row is almost tangent to the edge and cannot define its side.

    let orientation = 0;

    const frames = ring.map(([id, inside], i) => {
      const p = pos(id),
        N = new THREE.Vector3().fromBufferAttribute(normals, id).normalize();

      const chord = pos(ring[(i + 1) % ring.length][0]).sub(
        pos(ring[(i + ring.length - 1) % ring.length][0]),
      );

      const inward = N.clone().cross(chord);

      orientation += inward.dot(pos(inside).sub(p).normalize());

      return { p, N, inward: inward.normalize() };
    });

    const flip = orientation < 0;

    for (let i = 0; i < ring.length; i++) {
      const id = ring[i][0],
        { p, N, inward } = frames[i];

      if (flip) inward.negate();

      const w = legOpening
        ? width * (0.35 + 0.65 * smooth(3.2, 3.46, p.y))
        : width;

      for (let j = 0; j < profile.length; j++) {
        const [u, h] = profile[j];

        vertex(
          p
            .clone()
            .addScaledVector(inward, w * u)
            .addScaledVector(N, w * h),
          uv[id * 2],
          Math.max(0, u) * w,
        );

        if (j) {
          const k = first + i * profile.length + j - 1,
            next = first + ((i + 1) % ring.length) * profile.length + j - 1;

          quad(k, next, k + 1, next + 1, flip);
        }
      }
    }
  }

  const waistEdge = (panel) =>
    panel[rows].map((id, i) => [id, panel[rows - 1][i]]);

  const centerTop = (strip) =>
    strip[rows].map((id, i) => [id, strip[rows - 1][i]]);

  bind(
    [
      ...waistEdge(sides[0]),
      ...centerTop(joins[0]),
      ...waistEdge(sides[1]).reverse(),
      ...centerTop(joins[1]).reverse(),
    ],
    0.021,
  );

  for (let i = 0; i < sides.length; i++) {
    const panel = sides[i],
      legEdge = panel[0].map((id, k) => [id, panel[1][k]]);

    bind(legEdge.concat(edgeLoops[i]), 0.012, true);
  }

  const clothNormals = normals.array.slice();

  g.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));

  g.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(indices);
  g.deleteAttribute("normal");
  g.computeVertexNormals();

  g.attributes.normal.array.set(clothNormals);

  return new THREE.Mesh(
    g,
    surfaceMaterial(
      common +
        `

 void main(){

  vec3 N=normalize(vNormal),V=sightLine();

  if(dot(N,V)<0.)N=-N;

  // Follow the knitting courses around the pelvis, including at the side

  // straps. Filter individual loops as soon as they shrink below a pixel.

  float az=atan(vLocal.x,vLocal.z+.052)/tau;

  vec2 yarn=vec2(az*708.,vLocal.y*297.);

  float wale=band(yarn.x+.19*cos(tau*yarn.y));

  float course=band(yarn.y+.23*cos(tau*yarn.x));

  float fiber=.60*wale+.40*course;

  vec2 tex=vec2(az*150.,vLocal.y*46.);

  float marl=.55*(noise(tex*vec2(2.,4.))-.5)+.45*(noise(tex*vec2(1.5,11.))-.5);

  vec3 T=normalize(vec3(N.z,0.,-N.x)+vec3(.0001)),B=normalize(cross(N,T));

  N=normalize(N+.048*wale*T+.030*course*B);

  float binding=1.-smoothstep(.010,.019,vUv.y);

  float stitch=bell(vUv.y,.0125,.0017)*(.5+.5*band(az*390.+vLocal.y*210.));

  // Dusty lilac sampled on the diffusely lit front panel of the reference.

  vec3 dye=vec3(.794,.676,.819)*(.98+.038*marl+.021*fiber-.031*binding);

  dye+=binding*vec3(.013,.010,.022);

  vec3 K=normalize(vec3(-.81,.70,.65)),S=normalize(vec3(.67,.58,-.84));

  float key=smoothstep(-.35,.90,dot(N,K));

  float fill=smoothstep(-.18,.94,dot(N,S));

  // Modal has a broad diffuse response. The leg openings turn into the

  // occluded underside over a longer arc than the small elastic highlight.

  vec3 color=dye*(.47+.54*key+.34*fill);

  float nv=clamp(dot(N,V),0.,1.);

  float silk=.60*pow(max(dot(N,normalize(K+V)),0.),18.)+.35*pow(max(dot(N,normalize(S+V)),0.),13.);

  color+=vec3(.116,.113,.109)*silk+.033*pow(1.-nv,2.5)*(.28+.72*max(key,fill));

  color+=(.023*fiber+.017*marl)*(.55+.45*key)+.032*stitch;

  float enclosure=bell(vLocal.x,0.,.16)*(1.-smoothstep(3.12,3.46,vLocal.y));

  color*=1.-.25*enclosure*(.33+.67*smoothstep(-.2,.87,-N.y));

  color*=1.-.30*seatCavity(vLocal);

  gl_FragColor=vec4(color*hemLight(vLocal),1.);

 }`,
      { edgeTexture: { value: edgeTexture } },
      { side: THREE.DoubleSide, transparent: false, depthWrite: true },
    ),
  );
})();

body.add(modalBriefs);

const skirtFabric = `

uniform float skirtStyle;

uniform sampler2D tartanTile;

uniform sampler2D woolTile;

vec3 tailoredDye(vec2 uv,vec3 original){

 if(skirtStyle<.5)return original;

 if(skirtStyle>2.5)return vec3(.854,.849,.831);

 return texture2D(tartanTile,uv).rgb;

}

vec2 pileUV(vec2 cloth){

 return cloth*vec2(14.,2.6)+.058*vec2(sin(tau*(cloth.x*3.+cloth.y*.71)),cos(tau*(cloth.x*4.-cloth.y*.67)));

}

// Diffuse light within the dyed yarn, plus soft grazing light from the raised nap.

vec3 flannel(vec3 dye,vec2 chart,vec3 N,float pile,float occlusion){

 vec2 uv=pileUV(chart);

 vec3 fibres=texture2D(woolTile,uv).rgb;

 vec2 slope=vec2(textureOffset(woolTile,uv,ivec2(1,0)).g,textureOffset(woolTile,uv,ivec2(0,1)).g)-fibres.gg;

 vec3 across=normalize(cross(vec3(0.,1.,0.),N)+vec3(.00001)),along=normalize(cross(N,across));

 N=normalize(N-pile*.46*(slope.x*across+slope.y*along));

 float loft=texture2D(woolTile,uv*vec2(.5,.53)+vec2(.37,.21)).r-.45;

 float marl=(fibres.r-.45)*1.60+loft*.68;

 float az=tau*chart.x;

 float tufts=noise(vec2(cos(az)*32.+sin(az)*8.,sin(az)*30.+chart.y*22.))-.5;

 float lambert=dot(N,keyLight()),facing=abs(dot(N,sightLine()));

 float light=.48+.49*max((lambert+.18)/1.18,0.)+.11*max(dot(N,normalize(vec3(.71,.48,.42))),0.);

 float grazing=pow(1.-clamp(facing,0.,1.),2.)*(.27+.73*max(lambert,0.));

 // Undyed, pale yarn shows its nap mainly through relief and occlusion.

 // Dark mélange yarn also scatters lighter individual fibres into the dye.

 float pale=smoothstep(.18,.80,dot(dye,vec3(.24,.63,.13)));

 vec3 wool=dye*(1.+pile*(marl*mix(.70,.23,pale)+tufts*mix(.13,.047,pale)));

 wool+=vec3(.063,.061,.057)*pile*(marl+.82*fibres.b)*(1.-.65*pale);

 return (wool*light+pile*grazing*(.64+dye*.35)*(.050+.13*fibres.b+.033*tufts))*occlusion;

}`;

const skirtFragment =
  common +
  skirtFabric +
  `

void main(){

 vec3 N=normalize(vNormal);if(!gl_FrontFacing)N=-N;

 float d=vUv.y*1.36, p=fract(vUv.x*18.);

 float w=fwidth(d)*.8;

 float ribbon=(smoothstep(.034-w,.034+w,d)-smoothstep(.058-w,.058+w,d))+(smoothstep(.078-w,.078+w,d)-smoothstep(.111-w,.111+w,d));

 float selvage=bell(d,.012,.004)+bell(d,.119,.0025);

 float groove=bell(p,.27,.128)+.24*bell(p,.43,.14);

 float ao=1.-.36*groove*(1.-smoothstep(.78,1.,vUv.y));

 vec3 base=mix(vec3(.163,.170,.189),vec3(.75,.735,.700),ribbon);

 // The sett is laid out in the cut panel, so both yarn directions bend with each pleat.

 base=tailoredDye(vUv*vec2(12.,3.3),base);

 float trim=skirtStyle<.5?ribbon:0.;

 vec3 C=flannel(base,vUv,N,(1.-.40*trim)*(1.-.24*groove),ao);

 if(skirtStyle<.5){

  float ribbonEdge=bell(d,.034,.003)+bell(d,.079,.003);

  C+=.019*ribbonEdge;

  C*=1.-.09*(bell(d,.060,.0035)+bell(d,.114,.0035));

 }

 C+=selvage*(.021+.013*band(vUv.x*460.));

 C*=1.-.075*bell(d,.018,.0055);

 gl_FragColor=vec4(C,1.);

}`;

const folds = [
  [0, 0, 0.035],
  [0.065, 0.061, 0.027],
  [0.14, 0.108, 0.002],
  [0.24, 0.151, -0.095],
  [0.3, 0.196, -0.109],
  [0.4, 0.29, -0.045],
  [0.5, 0.4, -0.012],
  [0.67, 0.56, 0.008],
  [0.86, 0.82, 0.021],
  [1, 1, 0.035],
];

const foldSlopes = curveSlopes(folds);

function foldDepth(phase) {
  return (sampleCurve(folds, foldSlopes, phase, 2) + 0.109) / 0.144;
}

function pleating(v) {
  return (0.99 - 0.42 * smooth(0.36, 1, v)) * (1 - smooth(0.82, 1, v));
}

// A closed horizontal collision envelope includes both thighs and their stockings.

// Support planes enclose the space between the legs, so a pleat cannot slip between them.

const skirtColumns = 18 * 32,
  skirtRows = 36,
  seamThickness = 0.006;

function waistFit(y) {
  return smooth(skirtSeamY - 0.267, skirtSeamY - 0.018, y);
}

const dressHull = (() => {
  const Y = 144,
    A = 128,
    minY = 2.39,
    maxY = 4.39,
    centerZ = dressCenterZ;

  const radii = new Float32Array((Y + 1) * (A + 1)),
    contact = new Float32Array(radii.length);

  const sine = Array.from({ length: A }, (_, a) => Math.sin((a / A) * TAU)),
    cosine = Array.from({ length: A }, (_, a) => Math.cos((a / A) * TAU));

  // At the lowered waist the band crosses the outer knit and the bindings.

  // Measure their actual triangle sections in the same polar grid as the body.

  const liners = new Float32Array(radii.length);

  for (const mesh of [modalBriefs, ...legs.map((l) => l.cloth)]) {
    const g = mesh.geometry,
      p = g.attributes.position,
      ix = g.index.array;

    for (let k = 0; k < ix.length; k += 3) {
      const ids = [ix[k], ix[k + 1], ix[k + 2]],
        heights = ids.map((i) => p.getY(i));

      const low = Math.max(3.45, Math.min(...heights)),
        high = Math.max(...heights);

      for (
        let j = Math.ceil(((low - minY) * Y) / (maxY - minY));
        j <= Math.min(Y, ((high - minY) * Y) / (maxY - minY));
        j++
      ) {
        const y = minY + ((maxY - minY) * j) / Y,
          section = [];

        for (let e = 0; e < 3; e++) {
          const f = (e + 1) % 3;
          if (heights[e] > y === heights[f] > y) continue;

          const t = (y - heights[e]) / (heights[f] - heights[e]),
            a = ids[e],
            b = ids[f];

          section.push([
            THREE.MathUtils.lerp(p.getX(a), p.getX(b), t),
            THREE.MathUtils.lerp(p.getZ(a), p.getZ(b), t) - centerZ,
          ]);
        }

        if (section.length !== 2) continue;

        const [[x, z], [qx, qz]] = section,
          dx = qx - x,
          dz = qz - z,
          cross = x * dz - z * dx;

        const angle = (Math.atan2(x, z) * A) / TAU,
          end = angle + (Math.atan2(-cross, x * qx + z * qz) * A) / TAU;

        for (
          let c = Math.ceil(Math.min(angle, end));
          c <= Math.floor(Math.max(angle, end));
          c++
        ) {
          const a = (c + A) % A,
            det = sine[a] * dz - cosine[a] * dx;
          if (Math.abs(det) < 1e-9) continue;

          const id = j * (A + 1) + a;
          liners[id] = Math.max(liners[id], cross / det);
        }
      }
    }
  }

  for (let j = 0; j <= Y; j++) {
    const y = minY + ((maxY - minY) * j) / Y;

    const rings =
      y <= torsoHeight
        ? [-1, 1].map((side) =>
            sine.map((sn, i) => {
              const p = legSectionPoint(i / A, y, side, 0.006);

              return [p.x, p.z - centerZ];
            }),
          )
        : [
            sine.map((sn, i) => {
              const p = pelvicSurface(y, sn, cosine[i], torsoSection(y));
              return [p.x, p.z - centerZ];
            }),
          ];

    const points = rings.flat();

    const support = sine.map((nx, k) =>
      points.reduce((m, p) => Math.max(m, nx * p[0] + cosine[k] * p[1]), 0),
    );

    for (let a = 0; a < A; a++) {
      const sx = sine[a],
        sz = cosine[a];
      let hull = Infinity,
        surface = 0;

      for (let k = 0; k < A; k++) {
        const dot = sx * sine[k] + sz * cosine[k];
        if (dot > 0.05) hull = Math.min(hull, support[k] / dot);
      }

      for (const ring of rings)
        for (let k = 0; k < ring.length; k++) {
          const p = ring[k],
            q = ring[(k + 1) % ring.length],
            dx = q[0] - p[0],
            dz = q[1] - p[1];

          const det = sx * dz - sz * dx;
          if (Math.abs(det) < 1e-8) continue;

          const t = (p[0] * sz - p[1] * sx) / det;

          if (t >= 0 && t <= 1)
            surface = Math.max(surface, (p[0] * dz - p[1] * dx) / det);
        }

      // Broadcloth bridges the central hollow, but can still curve over each hip.

      const bridge =
        0.046 *
        Math.max(-sz, 0) *
        smooth(3.01, 3.31, y) *
        (1 - smooth(3.77, 4.18, y));

      const padding = 0.012 - 0.011 * waistFit(y);

      const id = j * (A + 1) + a;

      radii[id] = Math.max(surface, hull - bridge, liners[id]) + padding;
    }

    radii[j * (A + 1) + A] = radii[j * (A + 1)];
  }

  // A hanging panel clears the widest support above it. Continue its drop

  // below that contact instead of tracing the crease under the buttock.

  const hanging = radii.slice(),
    dy = (maxY - minY) / Y;

  for (let j = Y - 1; j >= 0; j--)
    for (let a = 0; a <= A; a++) {
      const k = j * (A + 1) + a;

      const slope = 0.052 + 0.036 * Math.abs(sine[a % A]);

      hanging[k] = Math.max(radii[k], hanging[k + A + 1] + slope * dy);
    }

  function sample(x, y, z, pattern = false) {
    const fy = clamp(((y - minY) / (maxY - minY)) * Y, 0, Y - 0.00001);

    const az = Math.atan2(x, z - centerZ) / TAU,
      fa = (az - Math.floor(az)) * A;

    const j = Math.floor(fy),
      i = Math.floor(fa),
      o = j * (A + 1) + i,
      k = o + A + 1;

    const u = fa - i,
      v = fy - j;

    if (pattern) {
      const lo = hanging[o] * (1 - u) + hanging[o + 1] * u,
        hi = hanging[k] * (1 - u) + hanging[k + 1] * u;

      return lo + (hi - lo) * v;
    }

    const r00 = Math.max(radii[o], contact[o]),
      r10 = Math.max(radii[o + 1], contact[o + 1]);

    const r01 = Math.max(radii[k], contact[k]),
      r11 = Math.max(radii[k + 1], contact[k + 1]);

    return (r00 + (r10 - r00) * u) * (1 - v) + (r01 + (r11 - r01) * u) * v;
  }

  function deposit(x, y, z) {
    if (y < minY || y > maxY) return;

    const r = Math.hypot(x, z - centerZ),
      az = Math.atan2(x, z - centerZ) / TAU;

    const ix = Math.round((az - Math.floor(az)) * A),
      jy = Math.round(((y - minY) / (maxY - minY)) * Y);

    const norm = jy * (A + 1) + (ix % A);

    if (r < radii[norm] - 0.015) return;

    for (let j = Math.max(0, jy - 2); j <= Math.min(Y, jy + 2); j++)
      for (let i = -2; i <= 2; i++) {
        const a = (ix + i + A) % A,
          k = j * (A + 1) + a;

        const radius =
          r +
          0.013 -
          0.01 * Math.max(0, Math.abs(i) - 1) -
          0.012 * Math.max(0, Math.abs(j - jy) - 1);

        contact[k] = Math.max(contact[k], radius);

        if (a === 0) contact[k + A] = contact[k];
      }
  }

  return { centerZ, sample, deposit, clear: () => contact.fill(0) };
})();

// Trace the cut on the body ellipse, with a dipped front and a higher side waist.

function waistbandTop(nx, nz) {
  const front = nz / Math.hypot(0.55 * nx, nz);

  return skirtFrontWaist + 0.066 * (1 - front * front) + 0.023 * (1 - front);
}

function waistSeamHeight(nx, nz) {
  return skirtSeamY + 0.86 * (waistbandTop(nx, nz) - skirtFrontWaist);
}

function waistbandEase(nx, nz) {
  const front = Math.max(0, nz);

  return 0.003 + 0.008 * front * front + 0.004 * nx * nx;
}

function waistRadius(y, nx, nz) {
  const { width, front, back } = torsoSection(y),
    depth = (front - back) / 2,
    offset = dressCenterZ - (front + back) / 2;

  const a = (nx / width) ** 2 + (nz / depth) ** 2,
    b = (nz * offset) / (depth * depth);

  return (-b + Math.sqrt(b * b + a * (1 - (offset / depth) ** 2))) / a;
}

function waistSupport(y, nx, nz) {
  const skin = waistRadius(y, nx, nz);

  const layers = dressHull.sample(nx, y, dressCenterZ + nz);

  return (
    skin +
    Math.max(0, layers - skin) *
      (1 - smooth(tightsTop + 0.006, tightsTop + 0.065, y))
  );
}

function fittedWaistRadius(y, nx, nz) {
  // The sewn twill spans the abrupt change in slope at the knit binding.

  // Fair both sides of the join over the same short length of the pattern.

  const r = waistSupport(y, nx, nz),
    span = 0.021;

  const chord =
    (waistSupport(y - span, nx, nz) + waistSupport(y + span, nx, nz)) * 0.5;

  return r + clamp((chord - r) * 0.82, -0.001, 0.0028);
}

function fittedPleat(u, v) {
  const sector = Math.min(17, Math.floor(u * 18)),
    f = u * 18 - sector,
    amount = pleating(v);

  const phase = f + amount * (sampleCurve(folds, foldSlopes, f, 1) - f);

  const base = ((sector + phase) / 18) * TAU,
    drop = 1 - v,
    layer = foldDepth(f);

  const a =
    base +
    0.13 +
    0.05 * v +
    0.03 * drop * Math.sin(3 * base + 0.62) +
    0.017 * drop * Math.cos(5 * base + v);

  const sx = Math.sin(a),
    cz = Math.cos(a);

  const arc =
    0.047 * Math.sin(3 * a + 0.45) +
    0.024 * Math.sin(5 * a - 1.1) +
    0.013 * Math.cos(8 * a);

  const panelSag =
    -0.032 * Math.pow(Math.sin(Math.PI * clamp((f - 0.29) / 0.71, 0, 1)), 2);

  // Shape the cut over the hips, then let the lower panel flare away from them.

  const hipCurve = Math.sin(Math.PI * v);

  const width = 1.123 - 0.353 * v - 0.077 * v * v + 0.032 * hipCurve;

  const depth = 0.7 - 0.272 * v - 0.071 * v * v + 0.053 * hipCurve;

  const radius = Math.hypot(width * sx, depth * cz),
    nx = (width * sx) / radius,
    nz = (depth * cz) / radius;

  const seamY = waistSeamHeight(nx, nz);

  // Balance the free hem around the seat while keeping the centre-front length.

  // The fitted waist and radial collision support still follow the hips.

  const hemBalance = -0.054 + 0.015 * (1 - cz) + 0.008 * sx * sx;

  const y =
    2.978 +
    (seamY - 2.978) * v +
    Math.pow(drop, 1.35) *
      (0.56 * arc + 0.68 * panelSag + 0.012 * (1 - layer) + hemBalance);

  const support = dressHull.sample(nx, y, dressHull.centerZ + nz, true) + 0.023;

  const lip = 0.128 * amount * (0.94 + 0.06 * Math.sin(base * 3 + 0.4));

  const gutter = radius - 0.099 * amount;

  const valley = 0.5 * (gutter + support + Math.hypot(gutter - support, 0.035));

  // Compress the stacked layers near a support, retaining their radial order.

  const available = radius + 0.023 * amount - valley;

  const separation = clamp(available, 0.034 * amount, lip);

  let r = valley + separation * layer;

  const fitted = waistFit(y);

  if (fitted > 0)
    r += (fittedWaistRadius(y, nx, nz) + seamThickness - r) * fitted;

  return new THREE.Vector3(nx * r, y, dressHull.centerZ + nz * r);
}

// Pleated skirt mesh (uses ShaderMaterial with tartanTile & woolTile textures)
const skirt = new THREE.Mesh(
  grid(skirtColumns, skirtRows, fittedPleat),
  new THREE.ShaderMaterial({
    vertexShader,
    fragmentShader: skirtFragment,
    uniforms: skirtUniforms,
    side: THREE.FrontSide,
  }),
);
skirt.name = "PleatedSkirt";

body.add(skirt);

// A sparse raised layer follows the live pleat positions and normals. At

// grazing angles the tallest fibre tips can break the silhouette of the hem.

const skirtPile = new THREE.Mesh(
  skirt.geometry,
  new THREE.ShaderMaterial({
    uniforms: skirtUniforms,
    transparent: true,
    depthWrite: false,

    vertexShader: vertexShader.replace(
      "vec4(position, 1.0)",
      "vec4(position + 0.0048 * normal, 1.0)",
    ),

    fragmentShader:
      common +
      skirtFabric +
      `

 void main(){

  vec2 uv=pileUV(vUv);

  vec3 fibre=texture2D(woolTile,uv).rgb;

  float width=max(fwidth(uv.x),fwidth(uv.y))*512.;

  float edge=1.-abs(dot(normalize(vNormal),sightLine()));

  float alpha=smoothstep(.10,.72,fibre.b)*(.23+.65*edge*edge)*(1.-smoothstep(2.0,5.5,width));

  if(alpha<.015)discard;

  float d=vUv.y*1.36;

  float ribbon=step(.034,d)*(1.-step(.058,d))+step(.078,d)*(1.-step(.111,d));

  vec3 dye=tailoredDye(vUv*vec2(12.,3.3),mix(vec3(.163,.170,.189),vec3(.75,.735,.70),ribbon));

  float diffuse=.62+.34*max(dot(normalize(vNormal),keyLight()),0.);

  gl_FragColor=vec4(dye*diffuse+vec3(.070,.068,.064)*(.35+fibre.r),alpha);

 }`,
  }),
);

skirt.add(skirtPile);

// A closed shell, from the outer lip around the rolled hem, up the reverse

// of every pleat and back to the waist seam. Offsets are measured normal to

// the moving fabric, so the thickness is visible even on a lifted panel.

const hemTurn = [
  [0, 0, 0],
  [0, 0.003, 0.0055],
  [0, 0.009, 0.0095],
  [0, 0.016, 0.0105],

  [0, 0.023, 0.0078],
  [0, 0.026, 0.002],
  [0.009, 0.025, 0],
  [0.034, 0.023, 0],
  [0.057, 0.021, 0],
  [0.069, 0.012, 0],
];

for (let row = Math.ceil(0.07 * skirtRows); row <= skirtRows; row++) {
  const v = row / skirtRows;

  hemTurn.push([v, 0.009 - 0.0065 * smooth(0.68, 1, v), 0]);
}

hemTurn.push([1, 0, 0]);

const hemGeometry = grid(
  skirtColumns,
  hemTurn.length - 1,
  (u, v) => new THREE.Vector3(u, v, 0),
);

const hemPositions = hemGeometry.attributes.position,
  hemUvs = hemGeometry.attributes.uv;

const hemRows = hemTurn.length;

for (let j = 0; j < hemRows; j++)
  for (let i = 0; i <= skirtColumns; i++) {
    hemUvs.setXY(j * (skirtColumns + 1) + i, i / skirtColumns, hemTurn[j][0]);
  }

// The lining faces the inside of the skirt.

const hemIndex = hemGeometry.index.array;

for (let i = 0; i < hemIndex.length; i += 3) {
  const b = hemIndex[i + 1];
  hemIndex[i + 1] = hemIndex[i + 2];
  hemIndex[i + 2] = b;
}

hemPositions.setUsage(THREE.DynamicDrawUsage);

const hemFacing = new THREE.Mesh(
  hemGeometry,
  surfaceMaterial(
    common +
      skirtFabric +
      `

void main(){

 vec3 N=normalize(vNormal);if(!gl_FrontFacing)N=-N;

 vec3 dye=tailoredDye(vUv*vec2(12.,3.3),vec3(.147,.155,.181));

 float bound=bell(vUv.y,.056,.0023)*(.63+.37*band(vUv.x*340.));

 float turn=1.-smoothstep(.008,.074,vUv.y);

 vec3 color=flannel(dye,vUv,N,.55,.78+.13*turn)+.022*bound;

 gl_FragColor=vec4(color,1.);

}`,
    skirtUniforms,
    { side: THREE.FrontSide },
  ),
);

body.add(hemFacing);

function updateHemFacing(shell) {
  const stride = skirtColumns + 1,
    normal = skirt.geometry.attributes.normal;

  for (let j = 0; j < hemRows; j++) {
    const [v, inset, drop] = hemTurn[j],
      row = v * skirtRows,
      lo = Math.min(skirtRows - 1, Math.floor(row)),
      f = row - lo;

    for (let i = 0; i < stride; i++) {
      const a = lo * stride + i,
        b = a + stride,
        dx = shell.getX(b) - shell.getX(a),
        dy = shell.getY(b) - shell.getY(a),
        dz = shell.getZ(b) - shell.getZ(a);

      const x = shell.getX(a) + f * dx,
        y = shell.getY(a) + f * dy,
        z = shell.getZ(a) + f * dz;

      let nx = THREE.MathUtils.lerp(normal.getX(a), normal.getX(b), f),
        ny = THREE.MathUtils.lerp(normal.getY(a), normal.getY(b), f),
        nz = THREE.MathUtils.lerp(normal.getZ(a), normal.getZ(b), f);

      // At a pressed crease the two sides share a narrow bend. Limit lateral

      // offsets there to keep the reverse weave inside its own outer fold.

      const rz = z - dressCenterZ,
        r = Math.hypot(x, rz) || 1,
        rx = x / r,
        radialZ = rz / r;

      const turn = 0.72 * (1 - smooth(0.08, 0.68, nx * rx + nz * radialZ));

      nx += (rx - nx) * turn;
      ny *= 1 - turn;
      nz += (radialZ - nz) * turn;

      const depth = inset / (Math.hypot(nx, ny, nz) || 1),
        down = drop / (Math.hypot(dx, dy, dz) || 1);

      hemPositions.setXYZ(
        j * stride + i,
        x - depth * nx - down * dx,
        y - depth * ny - down * dy,
        z - depth * nz - down * dz,
      );
    }
  }

  hemPositions.needsUpdate = true;
  hemGeometry.computeVertexNormals();
  closeNormalSeam(hemGeometry, skirtColumns, hemRows - 1);

  hemGeometry.computeBoundingSphere();
}

// Map a pinch on the folded return to the driving triangle of the outer fabric.

function hemAttachment(hit) {
  const u = clamp(hit.uv.x, 0, 1) * skirtColumns,
    v = clamp(hit.uv.y, 0, 1) * skirtRows;

  const col = Math.min(skirtColumns - 1, Math.floor(u)),
    row = Math.min(skirtRows - 1, Math.floor(v));

  const fx = u - col,
    fy = v - row,
    stride = skirtColumns + 1,
    a = row * stride + col,
    b = a + stride;

  const ids = fx >= fy ? [a, a + 1, b + 1] : [a, b + 1, b],
    weights = fx >= fy ? [1 - fx, fx - fy, fy] : [1 - fy, fx, fy - fx];

  const point = new THREE.Vector3(),
    vertex = new THREE.Vector3(),
    positions = skirt.geometry.attributes.position;

  for (let k = 0; k < 3; k++)
    point.addScaledVector(
      vertex.fromBufferAttribute(positions, ids[k]),
      weights[k],
    );

  return {
    ...hit,
    object: skirt,
    point: skirt.localToWorld(point),
    face: { a: ids[0], b: ids[1], c: ids[2] },
  };
}

// Both panels use the exact same cut edge; no overlapping skirt or projecting lip.

const waistband = new THREE.Mesh(
  grid(skirtColumns, 16, (u, row) => {
    const panel = skirt.geometry.attributes.position,
      index = panel.count - 1 - skirtColumns + Math.round(u * skirtColumns);

    const p = new THREE.Vector3().fromBufferAttribute(panel, index);

    if (row === 0) return p;

    const t = row * 16,
      v = Math.min(1, t / 13),
      turn = Math.min(1, Math.max(0, t - 13));

    const inside = Math.max(0, (t - 14) / 2);

    const z = p.z - dressHull.centerZ,
      r = Math.hypot(p.x, z),
      nx = p.x / r,
      nz = z / r;

    const y =
      THREE.MathUtils.lerp(p.y, waistbandTop(nx, nz), v) + 0.0025 * turn;

    // The stitched band leaves the last course of the pleat on its tangent.

    // It then curves over the hip and gradually takes up its wearing ease.

    const cut = r - seamThickness,
      below = fittedWaistRadius(p.y - 0.026, nx, nz);

    const continued = cut + ((cut - below) * (y - p.y)) / 0.026;

    const support = fittedWaistRadius(y, nx, nz);

    const alongSeam = THREE.MathUtils.lerp(
      Math.max(waistSupport(y, nx, nz) - 0.003, continued),
      support,
      smooth(0.01, 0.051, y - p.y),
    );

    // The bound top rolls back into its own facing. Keep the air gap where the cut stands off the skin.

    const ease = waistbandEase(nx, nz) * smooth(0, 1, v);

    const thickness = seamThickness + 0.005 * Math.sin(Math.PI * v) ** 2;

    const outer = alongSeam + ease + thickness - 0.006 * turn;

    return new THREE.Vector3(
      nx * outer,
      y - 0.032 * inside,
      dressHull.centerZ + nz * outer,
    );
  }),
  surfaceMaterial(
    common +
      skirtFabric +
      `

void main(){

 float y=min(1.,vUv.y*16./13.);

 float stitch=bell(y,.09,.013)+.58*bell(y,.92,.014);

 vec3 N=normalize(vNormal);

 vec3 dye=tailoredDye(vec2(vUv.x*12.,3.3+y*.38),vec3(.139,.145,.162));

 vec3 cloth=flannel(dye,vec2(vUv.x,1.+y*.15),N,.69,1.);

 cloth+=.018*stitch*(.65+.35*band(vUv.x*420.));

 cloth*=1.-.18*smoothstep(14./16.,1.,vUv.y);

 gl_FragColor=vec4(cloth,1.);

}`,
    skirtUniforms,
    { side: THREE.DoubleSide },
  ),
);

body.add(waistband);

// Concentrate the front topology around the navel within the cropped torso.

function abdomenChart(u, v) {
  const az = abdomenAzimuth(u);

  const below = navelHeight - 0.095,
    above = navelHeight + 0.115;

  let y;

  if (v < 0.23) y = THREE.MathUtils.lerp(lowerAbdomenY, below, v / 0.23);
  else if (v < 0.64) y = THREE.MathUtils.lerp(below, above, (v - 0.23) / 0.41);
  else y = THREE.MathUtils.lerp(above, torsoMeshTop, (v - 0.64) / 0.36);

  return [az, y];
}

const abdomenColumns = 168,
  abdomenRows = 100;

const abdomenGeometry = grid(abdomenColumns, abdomenRows, (u, v) => {
  const [a, y] = abdomenChart(u, v),
    sn = Math.sin(a),
    cs = Math.cos(a);

  const { width, front: anterior, back } = torsoSection(y);

  const x = width * sn,
    pz = 0.5 * (anterior + back + (anterior - back) * cs),
    dy = y - navelHeight,
    dx = x - 0.085 * dy;

  const front = smooth(0.06, 0.89, cs),
    relief = smooth(lowerAbdomenY, navelHeight + 0.06, y);

  const ax = Math.abs(x),
    rise = smooth(-0.115, 0.755, dy),
    belly = gauss(dy, 0.315, 0.48);

  const rectus =
    0.025 * gauss(ax, 0.12 + 0.052 * rise, 0.125 + 0.03 * rise) * belly;

  const midline =
    0.0065 * gauss(x, 0.004 * Math.sin(5 * y), 0.043) * gauss(dy, 0.365, 0.37);

  const tendinous =
    0.007 * gauss(dy, 0.475 + 0.13 * ax, 0.04) * gauss(ax, 0.16, 0.12);

  const oblique =
    0.021 * gauss(ax, 0.34 + 0.12 * rise, 0.128) * gauss(dy, 0.275, 0.39);

  const furrow =
    0.009 * gauss(ax, 0.265 + 0.074 * rise, 0.06) * gauss(dy, 0.325, 0.35);

  const abdominalPlane =
    0.016 * gauss(dy, 0.025, 0.29) * gauss(x, 0, 0.28) +
    rectus -
    midline -
    tendinous +
    oblique -
    furrow;

  const pocketWidth = 0.015 + 0.008 * smooth(-0.026, 0.021, dy);

  const hollow =
    0.026 * gauss(dx, 0, 0.032) * gauss(dy, 0, 0.049) +
    0.023 *
      gauss(dx, 0, pocketWidth) *
      Math.exp(-Math.pow((dy - 0.005) / 0.029, 4));

  const lidY = 0.026 - 0.009 * (dx / 0.03) ** 2 + 0.07 * dx;

  const hood = 0.01 * gauss(dx, 0.001, 0.031) * gauss(dy, lidY, 0.0085);

  const lowerFold = 0.01 * gauss(dx, -0.002, 0.012) * gauss(dy, -0.014, 0.014);

  return new THREE.Vector3(
    x,
    y,
    pz + front * (relief * abdominalPlane - hollow + hood + lowerFold),
  );
});

// Retain metric texture density through the locally refined navel topology.

const bellyUv = abdomenGeometry.attributes.uv,
  bellyPosition = abdomenGeometry.attributes.position;

const contactDistance = new Float32Array(bellyUv.count);

for (let j = 0; j <= abdomenRows; j++)
  for (let i = 0; i <= abdomenColumns; i++) {
    const [az, y] = abdomenChart(i / abdomenColumns, j / abdomenRows);

    const id = j * (abdomenColumns + 1) + i,
      x = bellyPosition.getX(id),
      z = bellyPosition.getZ(id) - dressHull.centerZ;

    const radius = Math.hypot(x, z),
      nx = x / radius,
      nz = z / radius,
      top = waistbandTop(nx, nz);

    contactDistance[id] = bellyPosition.getY(id) - top;

    bellyUv.setXY(id, 0.5 + az / TAU, (y - lowerAbdomenY) / 1.72);
  }

abdomenGeometry.setAttribute(
  "heightAboveBand",
  new THREE.BufferAttribute(contactDistance, 1),
);

const upperBody = new THREE.Mesh(
  abdomenGeometry,
  surfaceMaterial(
    common +
      skinLayers +
      torsoLight +
      `

uniform float navelY;

varying float beltDistance;

void main(){

 vec3 N=normalize(vNormal);

 float angle=(vUv.x-.5)*tau,front=smoothstep(.20,.90,cos(angle));

 float dy=vLocal.y-navelY,dx=vLocal.x-.085*dy;

 float hollow=bell(dx,0.,.021)*bell(dy,.004,.031)*front;

 float lidY=.026-.009*(dx/.030)*(dx/.030)+.07*dx;

 float innerFold=bell(dx,.001,.022)*bell(dy,lidY-.010,.0065)*front;

 float warmth=.13*front*bell(dy,.005,.27)+.26*hollow-.15*(1.-front);

 float golden=.15+.32*abs(sin(angle))+.16*bell(dy,-.115,.12);

 SkinLayer skin=sampleSkin(N,warmth,golden,-.016);

 skin.color-=vec3(.034,.056,.049)*hollow;

 vec3 color=illuminateSkin(skin,0.,1.-.26*hollow-.18*innerFold);

 float underCloth=mix(hemLight(vLocal),1.,smoothstep(-.072,-.008,beltDistance));

 gl_FragColor=vec4(lightTorso(color,skin.normal)*underCloth,1.);

}`,
    {
      ...skinUniforms(5, 0.51, 0.31),
      edgeTexture: { value: edgeTexture },
      navelY: { value: navelHeight },
    },
  ),
);

upperBody.material.vertexShader =
  "attribute float heightAboveBand; varying float beltDistance;\n" +
  vertexShader.replace(
    "vUv = uv;",
    "vUv = uv; beltDistance = heightAboveBand;",
  );

body.add(upperBody);

let customBodyColliderMeshes = [];
let customBodyHull = null;

/**
 * Pre-bakes a fast O(1) polar heightfield collider (`Y × A` radial lookup)
 * in a single O(V) pass over vertex positions (zero raycasting, < 5ms even on
 * high-poly `.glb` models).
 */
function buildCustomBodyHull(meshes) {
  if (!meshes || !meshes.length) {
    customBodyHull = null;
    return;
  }

  body.updateMatrixWorld(true);
  const invBodyMatrix = body.matrixWorld.clone().invert();
  const box = new THREE.Box3();
  for (const m of meshes) box.expandByObject(m);

  const minY = box.min.y;
  const maxY = box.max.y;
  const heightSpan = Math.max(1e-5, maxY - minY);
  const centerZ = dressHull.centerZ;
  const Y_BINS = 72;
  const A_BINS = 48;
  const radii = new Float32Array((Y_BINS + 1) * (A_BINS + 1));

  const vtx = new THREE.Vector3();
  const toBodyLocal = new THREE.Matrix4();

  for (const mesh of meshes) {
    const posAttr = mesh.geometry?.attributes?.position;
    if (!posAttr) continue;
    toBodyLocal.multiplyMatrices(invBodyMatrix, mesh.matrixWorld);

    for (let idx = 0; idx < posAttr.count; idx++) {
      vtx.fromBufferAttribute(posAttr, idx).applyMatrix4(toBodyLocal);
      const fy = ((vtx.y - minY) / heightSpan) * Y_BINS;
      const j = clamp(Math.round(fy), 0, Y_BINS);

      const relX = vtx.x;
      const relZ = vtx.z - centerZ;
      const r = Math.hypot(relX, relZ);
      const az = Math.atan2(relX, relZ) / TAU;
      const a = Math.floor((az - Math.floor(az)) * A_BINS) % A_BINS;

      const cell = j * (A_BINS + 1) + a;
      if (r > radii[cell]) radii[cell] = r;
    }
  }

  for (let j = 0; j <= Y_BINS; j++) {
    radii[j * (A_BINS + 1) + A_BINS] = radii[j * (A_BINS + 1)];
  }

  customBodyHull = { minY, maxY, centerZ, Y_BINS, A_BINS, radii };
}

/**
 * O(1) bilinear lookup against the pre-baked `.glb` polar hull.
 */
function resolveCustomBodyCollision(
  positionBuffer,
  coordOffset,
  centerX,
  centerZ,
  padding,
) {
  if (!customBodyHull) return false;
  const { minY, maxY, Y_BINS, A_BINS, radii } = customBodyHull;
  const posX = positionBuffer[coordOffset];
  const posY = positionBuffer[coordOffset + 1];
  const posZ = positionBuffer[coordOffset + 2];
  const relX = posX - centerX;
  const relZ = posZ - centerZ;
  const radialDist = Math.hypot(relX, relZ);
  if (radialDist < 1e-6) return false;

  const fy = clamp(
    ((posY - minY) / Math.max(1e-5, maxY - minY)) * Y_BINS,
    0,
    Y_BINS - 1e-4,
  );
  const az = Math.atan2(relX, relZ) / TAU;
  const fa = (az - Math.floor(az)) * A_BINS;

  const j = Math.floor(fy);
  const i = Math.floor(fa);
  const u = fa - i;
  const v = fy - j;
  const o = j * (A_BINS + 1) + i;
  const k = o + A_BINS + 1;

  const r00 = radii[o];
  const r10 = radii[o + 1];
  const r01 = radii[k];
  const r11 = radii[k + 1];
  const hullR = (r00 + (r10 - r00) * u) * (1 - v) + (r01 + (r11 - r01) * u) * v;
  if (hullR <= 0) return false;

  const surfaceRadius = hullR + padding;
  if (radialDist < surfaceRadius) {
    const pushScale = surfaceRadius / radialDist;
    positionBuffer[coordOffset] = centerX + relX * pushScale;
    positionBuffer[coordOffset + 2] = centerZ + relZ * pushScale;
    return true;
  }
  return false;
}

/**
 * ============================================================================
 * SKIRT CLOTH SIMULATION (`skirtDrapeSimulation`)
 * ============================================================================
 * Verlet + Position-Based Dynamics (PBD) cloth solver for the 18-pleat skirt.
 *
 * Simulation Pipeline:
 *  1. Particle Grid & Mass Initialization — builds a closed cylindrical grid of
 *     coarse simulation nodes aligned to pleat landmarks.
 *  2. Constraint Topology — creates structural warp/weft, shear diagonal,
 *     2-hop bend, and pleat-memory distance links.
 *  3. Render-Mesh Barycentric Binding — maps coarse simulation deltas onto the
 *     high-resolution render mesh vertices.
 *  4. Wind Field Evaluation — computes per-column traveling gust velocity with
 *     spatial/temporal turbulence.
 *  5. Verlet Integration — integrates gravity, aerodynamic drag/lift/pressure,
 *     coupled stocking-grab forcing, and velocity damping.
 *  6. PBD Constraint Relaxation — runs alternating forward/reverse Gauss-Seidel
 *     passes to satisfy distance constraints, pinch pins, and body collision.
 *  7. Pleat Panel Ordering & Render Flush — enforces monotonic azimuth ordering
 *     around the skirt circumference, updates vertex normals, and writes shadows.
 */
const skirtDrapeSimulation = (() => {
  // 1. Particle Grid Initialization: one simulation column per pleat landmark, joined across the back seam.
  const pleatPhases = folds.slice(0, -1).map((row) => row[0]);
  const columnCount = pleatPhases.length * 18;
  const rowCount = 18;
  const particleCount = columnCount * (rowCount + 1);

  // Double-buffered Verlet state: rest shape, current position, previous position.
  const restPositions = new Float32Array(particleCount * 3);
  const particlePositions = new Float32Array(restPositions.length);
  const previousPositions = new Float32Array(restPositions.length);

  // Per-particle inverse mass / pin mobility (0 = pinned waistband), hem falloff weight, and radial clearance.
  const particleMobility = new Float32Array(particleCount);
  const hemWeights = new Float32Array(particleCount);
  const pleatClearance = new Float32Array(particleCount);

  // Per-column aerodynamic state updated by the wind field generator.
  const columnAirSpeed = new Float32Array(columnCount);
  const columnFlowDelay = new Float32Array(columnCount);
  const columnExposure = new Float32Array(columnCount);

  // Precomputed stride-3 vertex offsets to cardinal neighbor particles (for fast normal computation).
  const leftParticleOffset = new Uint16Array(particleCount);
  const rightParticleOffset = new Uint16Array(particleCount);
  const upperParticleOffset = new Uint16Array(particleCount);
  const lowerParticleOffset = new Uint16Array(particleCount);

  const getGridParticleIndex = (colIdx, rowIdx) =>
    rowIdx * columnCount + ((colIdx + columnCount) % columnCount);

  for (let rowIdx = 0; rowIdx <= rowCount; rowIdx++) {
    for (let colIdx = 0; colIdx < columnCount; colIdx++) {
      const particleId = getGridParticleIndex(colIdx, rowIdx);
      const u =
        (Math.floor(colIdx / pleatPhases.length) +
          pleatPhases[colIdx % pleatPhases.length]) /
        18;
      const v = rowIdx / rowCount;

      fittedPleat(u, v).toArray(restPositions, 3 * particleId);

      // Pin top waistband rings smoothly (v near 1 -> mobility 0); bottom hem moves freely (1).
      particleMobility[particleId] = clamp((0.97 - v) * 7, 0, 1);
      hemWeights[particleId] = Math.pow(1 - v, 1.27);
      pleatClearance[particleId] =
        0.016 *
        foldDepth(pleatPhases[colIdx % pleatPhases.length]) *
        pleating(v);

      leftParticleOffset[particleId] =
        3 * getGridParticleIndex(colIdx - 1, rowIdx);
      rightParticleOffset[particleId] =
        3 * getGridParticleIndex(colIdx + 1, rowIdx);
      upperParticleOffset[particleId] =
        3 * getGridParticleIndex(colIdx, Math.min(rowCount, rowIdx + 1));
      lowerParticleOffset[particleId] =
        3 * getGridParticleIndex(colIdx, Math.max(0, rowIdx - 1));
    }
  }

  // 2. Mass & Air-Response Weighting:
  // Unequal panel widths carry different cloth masses; the stitched hem carries extra weight
  // per unit area, reducing both inverse mass and aerodynamic acceleration response.
  const particleAreas = new Float32Array(particleCount);
  const airPressureResponse = new Float32Array(particleCount);

  let totalSurfaceArea = 0;

  for (let particleId = 0; particleId < particleCount; particleId++) {
    const leftIdx = leftParticleOffset[particleId];
    const rightIdx = rightParticleOffset[particleId];
    const upIdx = upperParticleOffset[particleId];
    const downIdx = lowerParticleOffset[particleId];

    const tangentX = restPositions[rightIdx] - restPositions[leftIdx];
    const tangentY = restPositions[rightIdx + 1] - restPositions[leftIdx + 1];
    const tangentZ = restPositions[rightIdx + 2] - restPositions[leftIdx + 2];

    const bitangentX = restPositions[upIdx] - restPositions[downIdx];
    const bitangentY = restPositions[upIdx + 1] - restPositions[downIdx + 1];
    const bitangentZ = restPositions[upIdx + 2] - restPositions[downIdx + 2];

    particleAreas[particleId] =
      0.25 *
      Math.hypot(
        tangentY * bitangentZ - tangentZ * bitangentY,
        tangentZ * bitangentX - tangentX * bitangentZ,
        tangentX * bitangentY - tangentY * bitangentX,
      );

    totalSurfaceArea += particleAreas[particleId];
  }

  const meanSurfaceArea = totalSurfaceArea / particleCount;

  for (let particleId = 0; particleId < particleCount; particleId++) {
    const rowIdx = Math.floor(particleId / columnCount);

    airPressureResponse[particleId] =
      1 / (1.22 + 0.93 * Math.exp(-rowIdx / 1.35));

    particleMobility[particleId] *=
      clamp(
        meanSurfaceArea / Math.max(0.00001, particleAreas[particleId]),
        0.55,
        1.32,
      ) * airPressureResponse[particleId];
  }

  particlePositions.set(restPositions);
  previousPositions.set(restPositions);

  // 3. Constraint Graph Construction (structural, shear, bending, and pleat memory):
  const constraintPairs = [];
  const constraintRestLengths = [];
  const constraintStiffnesses = [];

  function addDistanceConstraint(particleA, particleB, baseStiffness) {
    constraintPairs.push(particleA, particleB);
    constraintStiffnesses.push(baseStiffness);

    const offsetA = 3 * particleA;
    const offsetB = 3 * particleB;
    constraintRestLengths.push(
      Math.hypot(
        restPositions[offsetA] - restPositions[offsetB],
        restPositions[offsetA + 1] - restPositions[offsetB + 1],
        restPositions[offsetA + 2] - restPositions[offsetB + 2],
      ),
    );
  }

  for (let rowIdx = 0; rowIdx <= rowCount; rowIdx++) {
    for (let colIdx = 0; colIdx < columnCount; colIdx++) {
      const particleA = getGridParticleIndex(colIdx, rowIdx);

      // Horizontal weft stretch + 2-hop horizontal bending stiffness.
      addDistanceConstraint(
        particleA,
        getGridParticleIndex(colIdx + 1, rowIdx),
        0.86,
      );
      addDistanceConstraint(
        particleA,
        getGridParticleIndex(colIdx + 2, rowIdx),
        0.21,
      );

      // Pleat-memory ties across a whole fold are deliberately softer than the yarn.
      addDistanceConstraint(
        particleA,
        getGridParticleIndex(colIdx + pleatPhases.length, rowIdx),
        0.042,
      );

      // Vertical warp stretch + diagonal shear constraints.
      if (rowIdx < rowCount) {
        addDistanceConstraint(
          particleA,
          getGridParticleIndex(colIdx, rowIdx + 1),
          0.95,
        );
        addDistanceConstraint(
          particleA,
          getGridParticleIndex(colIdx + 1, rowIdx + 1),
          0.38,
        );
        addDistanceConstraint(
          particleA,
          getGridParticleIndex(colIdx - 1, rowIdx + 1),
          0.38,
        );
      }

      // 2-hop vertical bending constraint.
      if (rowIdx < rowCount - 1) {
        addDistanceConstraint(
          particleA,
          getGridParticleIndex(colIdx, rowIdx + 2),
          0.35,
        );
      }
    }
  }

  const constraintEdgeIndices = new Uint16Array(constraintPairs);
  const constraintTargetLengths = new Float32Array(constraintRestLengths);
  const constraintWeights = new Float32Array(constraintStiffnesses);

  // 4. Render-Mesh Barycentric Binding:
  const skirtGeometry = skirt.geometry;
  const skirtPositionAttr = skirtGeometry.attributes.position;
  const renderRestPositions = skirtPositionAttr.array.slice();
  const skirtUvAttr = skirtGeometry.attributes.uv;

  const renderBindIndices = new Uint16Array(skirtPositionAttr.count * 4);
  const renderBindWeights = new Float32Array(renderBindIndices.length);
  const renderPleatClearances = new Float32Array(skirtPositionAttr.count);

  for (let vertexId = 0; vertexId < skirtPositionAttr.count; vertexId++) {
    const acrossPleats = skirtUvAttr.getX(vertexId) * 18;
    const pleatSector = Math.min(17, Math.floor(acrossPleats));
    const phaseInPleat = acrossPleats - pleatSector;

    renderPleatClearances[vertexId] =
      0.016 * foldDepth(phaseInPleat) * pleating(skirtUvAttr.getY(vertexId));

    let phaseIdx = 0;
    while (
      phaseIdx + 1 < pleatPhases.length &&
      pleatPhases[phaseIdx + 1] < phaseInPleat
    ) {
      phaseIdx++;
    }

    const blendU =
      (phaseInPleat - pleatPhases[phaseIdx]) /
      ((pleatPhases[phaseIdx + 1] ?? 1) - pleatPhases[phaseIdx]);

    const verticalGridPos = skirtUvAttr.getY(vertexId) * rowCount;
    const rowIdx = Math.min(rowCount - 1, Math.floor(verticalGridPos));
    const blendV = verticalGridPos - rowIdx;
    const baseCol = pleatSector * pleatPhases.length + phaseIdx;

    renderBindIndices.set(
      [
        getGridParticleIndex(baseCol, rowIdx),
        getGridParticleIndex(baseCol + 1, rowIdx),
        getGridParticleIndex(baseCol, rowIdx + 1),
        getGridParticleIndex(baseCol + 1, rowIdx + 1),
      ],
      vertexId * 4,
    );

    renderBindWeights.set(
      [
        (1 - blendU) * (1 - blendV),
        blendU * (1 - blendV),
        (1 - blendU) * blendV,
        blendU * blendV,
      ],
      vertexId * 4,
    );
  }

  skirtPositionAttr.setUsage(THREE.DynamicDrawUsage);

  let activePinch = null;
  let awakeRemainingSeconds = PHYSICS_CONFIG.sleepWakeDuration;
  let geometryDirty = true;
  let calmEquilibriumPose = null;

  let windDirectionX = 0.91;
  let windDirectionZ = 0.414;
  let lastGustCycleIndex = -1;

  /**
   * 5. Wind Field Generator:
   * Evaluates a traveling aerodynamic gust front across skirt columns.
   * Outside the active gust envelope the only external force on free cloth is gravity.
   *
   * @param {number} windTimeSeconds - Display clock seconds since simulation epoch.
   * @param {number} windStrength - Scalar multiplier (`0` disables wind).
   * @returns {boolean} True when any column receives non-negligible airflow.
   */
  function updateWindField(windTimeSeconds, windStrength) {
    const gustPeriod = Math.max(0.25, PHYSICS_CONFIG.windGustPeriod);
    const cyclePhase = windTimeSeconds % gustPeriod;

    if (!windStrength || cyclePhase > gustPeriod * 0.62) return false;

    const gustCycleIndex = Math.floor(windTimeSeconds / gustPeriod);

    if (gustCycleIndex !== lastGustCycleIndex) {
      lastGustCycleIndex = gustCycleIndex;

      const headingRadians =
        0.43 +
        0.49 * Math.sin(gustCycleIndex * 2.39) +
        0.14 * Math.sin(gustCycleIndex * 0.81);

      windDirectionX = Math.cos(headingRadians);
      windDirectionZ = Math.sin(headingRadians);

      for (let colIdx = 0; colIdx < columnCount; colIdx++) {
        const restX = restPositions[colIdx * 3];
        const restZ = restPositions[colIdx * 3 + 2] - dressHull.centerZ;
        const downstreamProjection =
          windDirectionX * restX + windDirectionZ * restZ;

        columnFlowDelay[colIdx] = 0.09 * (downstreamProjection + 1.25);
        columnExposure[colIdx] =
          0.81 -
          (0.19 * downstreamProjection) /
            Math.max(1e-5, Math.hypot(restX, restZ));
      }
    }

    const timeScale = 2.0 / gustPeriod;
    let peakAirSpeed = 0;

    for (let colIdx = 0; colIdx < columnCount; colIdx++) {
      const localGustTime = cyclePhase * timeScale - columnFlowDelay[colIdx];

      const gustEnvelope =
        smooth(0, 0.2, localGustTime) * (1 - smooth(0.51, 0.94, localGustTime));

      const harmonicTurbulence =
        1 +
        PHYSICS_CONFIG.windTurbulence *
          (0.115 *
            Math.sin(
              4.9 * localGustTime +
                0.65 * Math.cos((colIdx / columnCount) * TAU),
            ) +
            0.055 *
              Math.sin(8.3 * localGustTime + (colIdx / columnCount) * TAU * 2));

      columnAirSpeed[colIdx] =
        (PHYSICS_CONFIG.windBaseSpeed +
          0.12 * Math.sin(gustCycleIndex * 1.37)) *
        windStrength *
        gustEnvelope *
        harmonicTurbulence *
        columnExposure[colIdx];

      peakAirSpeed = Math.max(peakAirSpeed, columnAirSpeed[colIdx]);
    }

    return peakAirSpeed > 0.00001;
  }

  /**
   * 6a. Pointer Pinch Initialization:
   * Binds the pointer ray-hit on the skirt surface to a Gaussian cluster of
   * nearby simulation particles for smooth interactive dragging.
   */
  function beginPinch(rayHit) {
    const localContactPoint = body.worldToLocal(rayHit.point.clone());
    const anchorEstimate = new THREE.Vector3();
    const pinchPins = [];

    const hitTriangle = [rayHit.face.a, rayHit.face.b, rayHit.face.c];
    const cornerPositions = hitTriangle.map((vertexId) =>
      new THREE.Vector3().fromBufferAttribute(skirtPositionAttr, vertexId),
    );

    const barycentric = new THREE.Vector3();
    THREE.Triangle.getBarycoord(
      localContactPoint,
      ...cornerPositions,
      barycentric,
    );

    const vertexAttachmentWeights = new Map();

    hitTriangle.forEach((vertexId, cornerSlot) => {
      for (let bindSlot = 0; bindSlot < 4; bindSlot++) {
        const simParticleId = renderBindIndices[4 * vertexId + bindSlot];
        const weight =
          barycentric.getComponent(cornerSlot) *
          renderBindWeights[4 * vertexId + bindSlot];

        vertexAttachmentWeights.set(
          simParticleId,
          (vertexAttachmentWeights.get(simParticleId) || 0) + weight,
        );
      }
    });

    for (const [particleId, weight] of vertexAttachmentWeights) {
      anchorEstimate.addScaledVector(
        new THREE.Vector3().fromArray(particlePositions, 3 * particleId),
        weight,
      );
    }

    let nearestParticleId = 0;
    let bestSquaredDist = Infinity;

    for (let particleId = 0; particleId < particleCount; particleId++) {
      const offset = particleId * 3;
      const dx = particlePositions[offset] - anchorEstimate.x;
      const dy = particlePositions[offset + 1] - anchorEstimate.y;
      const dz = particlePositions[offset + 2] - anchorEstimate.z;
      const distSq = dx * dx + dy * dy + dz * dz;

      if (distSq < bestSquaredDist) {
        bestSquaredDist = distSq;
        nearestParticleId = particleId;
      }

      if (distSq < 0.11 * 0.11 && particleMobility[particleId] > 0) {
        pinchPins.push({
          particleId,
          restPinX: particlePositions[offset],
          restPinY: particlePositions[offset + 1],
          restPinZ: particlePositions[offset + 2],
          pinWeight: 0.62 * Math.exp(-distSq / 0.0048),
        });
      }
    }

    if (!pinchPins.length) {
      const offset = nearestParticleId * 3;
      pinchPins.push({
        particleId: nearestParticleId,
        restPinX: particlePositions[offset],
        restPinY: particlePositions[offset + 1],
        restPinZ: particlePositions[offset + 2],
        pinWeight: 0.7,
      });
    }

    activePinch = {
      triangle: hitTriangle,
      barycentric,
      point: localContactPoint,
      pins: pinchPins,
      delta: new THREE.Vector3(),
      worldOrigin: rayHit.point.clone(),
    };

    awakeRemainingSeconds = Math.min(2.5, PHYSICS_CONFIG.sleepWakeDuration);
    return activePinch;
  }

  /**
   * Computes the live world-space position of the currently pinched skirt triangle.
   */
  function getPinchWorldPosition(outVector) {
    outVector.set(0, 0, 0);

    for (let cornerSlot = 0; cornerSlot < 3; cornerSlot++) {
      const vertexId = activePinch.triangle[cornerSlot];
      const weight = activePinch.barycentric.getComponent(cornerSlot);

      outVector.x += skirtPositionAttr.getX(vertexId) * weight;
      outVector.y += skirtPositionAttr.getY(vertexId) * weight;
      outVector.z += skirtPositionAttr.getZ(vertexId) * weight;
    }

    return body.localToWorld(outVector);
  }

  /**
   * 6b. Body Collision Projection:
   * Pushes a cloth particle radially outward whenever it penetrates the torso/leg collision hull.
   */
  function resolveSkirtHullCollision(positionBuffer, offset, basePadding) {
    const posX = positionBuffer[offset];
    const relZ = positionBuffer[offset + 2] - dressHull.centerZ;
    const radialDist = Math.sqrt(posX * posX + relZ * relZ);

    const posY = positionBuffer[offset + 1];
    const blendedPadding =
      basePadding + (seamThickness - basePadding) * waistFit(posY);

    if (customBodyColliderMeshes.length) {
      resolveCustomBodyCollision(
        positionBuffer,
        offset,
        0,
        dressHull.centerZ,
        blendedPadding,
      );
      return;
    }

    const minHullRadius =
      dressHull.sample(posX, posY, positionBuffer[offset + 2]) + blendedPadding;

    if (radialDist < minHullRadius && radialDist > 1e-6) {
      const pushScale = minHullRadius / radialDist;
      positionBuffer[offset] = posX * pushScale;
      positionBuffer[offset + 2] = dressHull.centerZ + relZ * pushScale;
    }
  }

  /**
   * 7. Verlet Position Integration & PBD Constraint Relaxation Step:
   * Advances all free skirt particles by one fixed substep `deltaTime`.
   *
   * @param {number} deltaTime - Fixed physics substep in seconds.
   * @param {object|null} activeStockingGrab - Active stocking pinch coupling skirt hem sway.
   * @param {number} windTimeSeconds - Display clock seconds for wind evaluation.
   * @param {number} windStrength - Effective wind multiplier.
   */
  function stepSkirtPhysics(
    deltaTime,
    activeStockingGrab,
    windTimeSeconds,
    windStrength,
  ) {
    const isWindActive = updateWindField(windTimeSeconds, windStrength);
    const isExternallyForced =
      isWindActive || activePinch || activeStockingGrab;

    if (activePinch || activeStockingGrab) {
      awakeRemainingSeconds = PHYSICS_CONFIG.sleepWakeDuration;
    } else if (isWindActive) {
      awakeRemainingSeconds = Math.max(awakeRemainingSeconds, 0.8);
    }

    if (awakeRemainingSeconds <= 0) return;

    awakeRemainingSeconds -= deltaTime;
    geometryDirty = true;

    const dampingRate = activePinch
      ? PHYSICS_CONFIG.heldDamping
      : PHYSICS_CONFIG.damping;
    const velocityDampingFactor = Math.exp(-deltaTime * dampingRate);
    const gravityAccel = PHYSICS_CONFIG.gravity;

    // --- Pass A: Force Accumulation & Verlet Integration ---
    for (let particleId = 0; particleId < particleCount; particleId++) {
      if (!particleMobility[particleId]) continue;

      const offset = particleId * 3;
      const hemWeight = hemWeights[particleId];
      const pleatMemoryStiffness =
        3.8 + 12.2 * (1 - hemWeight) * (1 - hemWeight);

      let forceX = 0;
      let forceY = gravityAccel;
      let forceZ = 0;

      const airSpeed = isWindActive
        ? columnAirSpeed[particleId % columnCount]
        : 0;

      if (airSpeed > 0.005) {
        const leftIdx = leftParticleOffset[particleId];
        const rightIdx = rightParticleOffset[particleId];
        const upIdx = upperParticleOffset[particleId];
        const downIdx = lowerParticleOffset[particleId];

        const tangentX =
          particlePositions[rightIdx] - particlePositions[leftIdx];
        const tangentY =
          particlePositions[rightIdx + 1] - particlePositions[leftIdx + 1];
        const tangentZ =
          particlePositions[rightIdx + 2] - particlePositions[leftIdx + 2];

        const bitangentX =
          particlePositions[upIdx] - particlePositions[downIdx];
        const bitangentY =
          particlePositions[upIdx + 1] - particlePositions[downIdx + 1];
        const bitangentZ =
          particlePositions[upIdx + 2] - particlePositions[downIdx + 2];

        let normalX = tangentY * bitangentZ - tangentZ * bitangentY;
        let normalY = tangentZ * bitangentX - tangentX * bitangentZ;
        let normalZ = tangentX * bitangentY - tangentY * bitangentX;

        const invNormalLen =
          1 / Math.max(0.00001, Math.hypot(normalX, normalY, normalZ));
        normalX *= invNormalLen;
        normalY *= invNormalLen;
        normalZ *= invNormalLen;

        const relWindX =
          windDirectionX * airSpeed -
          (particlePositions[offset] - previousPositions[offset]) / deltaTime;
        const relWindY =
          (0.2 + 0.56 * hemWeight) * airSpeed -
          (particlePositions[offset + 1] - previousPositions[offset + 1]) /
            deltaTime;
        const relWindZ =
          windDirectionZ * airSpeed -
          (particlePositions[offset + 2] - previousPositions[offset + 2]) /
            deltaTime;

        const normalAirSpeed =
          relWindX * normalX + relWindY * normalY + relWindZ * normalZ;

        const aerodynamicPressure = clamp(
          1.85 * normalAirSpeed * Math.abs(normalAirSpeed),
          -60,
          60,
        );

        const viscousDrag = 0.49 * airSpeed;
        const inverseDensity = airPressureResponse[particleId];

        // Air entering the open hem exerts lift most strongly on the free lower panels.
        const hemLift =
          PHYSICS_CONFIG.windLiftFactor *
          hemWeight *
          hemWeight *
          airSpeed *
          airSpeed;

        const radialX = particlePositions[offset];
        const radialZ = particlePositions[offset + 2] - dressHull.centerZ;
        const outwardLiftScale =
          (0.5 * hemLift) / Math.max(0.01, Math.hypot(radialX, radialZ));

        forceX =
          inverseDensity *
          (aerodynamicPressure * normalX +
            viscousDrag * relWindX +
            outwardLiftScale * radialX);
        forceY +=
          inverseDensity *
          (aerodynamicPressure * normalY + viscousDrag * relWindY + hemLift);
        forceZ =
          inverseDensity *
          (aerodynamicPressure * normalZ +
            viscousDrag * relWindZ +
            outwardLiftScale * radialZ);
      }

      // Couple movement from an actively held stocking pinch underneath the skirt hem.
      if (activeStockingGrab?.held) {
        const pullVector = activeStockingGrab.target;
        const grabOrigin = activeStockingGrab.origin;
        const dx = restPositions[offset] - grabOrigin.x;
        const dz = restPositions[offset + 2] - grabOrigin.z;

        const verticalReach = smooth(
          2.08,
          Math.max(2.45, restPositions[offset + 1] - 0.12),
          grabOrigin.y,
        );
        const couplingInfluence =
          verticalReach * hemWeight * Math.exp(-(dx * dx + dz * dz) / 0.52);

        forceX += 40 * couplingInfluence * pullVector.x;
        forceZ += 40 * couplingInfluence * pullVector.z;
        forceY +=
          couplingInfluence *
          (24 * pullVector.y + 9 * Math.hypot(pullVector.x, pullVector.z));
      }

      // Verlet position step per spatial axis (X, Y, Z).
      for (let axis = 0; axis < 3; axis++) {
        const coordIdx = offset + axis;
        const currentCoord = particlePositions[coordIdx];
        const dampedVelocity =
          (currentCoord - previousPositions[coordIdx]) * velocityDampingFactor;

        const creaseRecovery = calmEquilibriumPose
          ? (calmEquilibriumPose[coordIdx] - currentCoord) *
            (4.5 + 2.5 * (1 - hemWeight))
          : 0;

        const totalAcceleration =
          (restPositions[coordIdx] - currentCoord) * pleatMemoryStiffness +
          creaseRecovery +
          (axis === 0 ? forceX : axis === 1 ? forceY : forceZ);

        particlePositions[coordIdx] =
          currentCoord +
          dampedVelocity +
          totalAcceleration * deltaTime * deltaTime;
        previousPositions[coordIdx] = currentCoord;
      }
    }

    // --- Pass B: Position-Based Constraint Relaxation (Length, Shear, Bend & Collision) ---
    // Alternating traversal direction each iteration avoids circumferential seam bias.
    const solverIterations = Math.max(
      1,
      Math.round(PHYSICS_CONFIG.stiffnessIterations),
    );
    const stiffnessScale = Math.max(0.05, PHYSICS_CONFIG.structuralStiffness);
    const bodyPadding = Math.max(0, PHYSICS_CONFIG.skirtBodyPadding);

    for (let iteration = 0; iteration < solverIterations; iteration++) {
      const reverseOrder = iteration % 2 === 1;

      for (
        let edgeStep = 0;
        edgeStep < constraintTargetLengths.length;
        edgeStep++
      ) {
        const edgeIdx = reverseOrder
          ? constraintTargetLengths.length - 1 - edgeStep
          : edgeStep;

        const particleA = constraintEdgeIndices[2 * edgeIdx];
        const particleB = constraintEdgeIndices[2 * edgeIdx + 1];
        const totalMobility =
          particleMobility[particleA] + particleMobility[particleB];
        if (totalMobility === 0) continue;

        const offsetA = 3 * particleA;
        const offsetB = 3 * particleB;
        const dx = particlePositions[offsetB] - particlePositions[offsetA];
        const dy =
          particlePositions[offsetB + 1] - particlePositions[offsetA + 1];
        const dz =
          particlePositions[offsetB + 2] - particlePositions[offsetA + 2];

        const currentLength = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (currentLength < 1e-6) continue;

        const effectiveStiffness = Math.min(
          0.99,
          constraintWeights[edgeIdx] * stiffnessScale,
        );
        const correctionFactor =
          (((currentLength - constraintTargetLengths[edgeIdx]) /
            currentLength) *
            effectiveStiffness) /
          totalMobility;

        const moveA = correctionFactor * particleMobility[particleA];
        const moveB = correctionFactor * particleMobility[particleB];

        particlePositions[offsetA] += moveA * dx;
        particlePositions[offsetA + 1] += moveA * dy;
        particlePositions[offsetA + 2] += moveA * dz;

        particlePositions[offsetB] -= moveB * dx;
        particlePositions[offsetB + 1] -= moveB * dy;
        particlePositions[offsetB + 2] -= moveB * dz;
      }

      if (activePinch) {
        const dragDelta = activePinch.delta;
        for (const pin of activePinch.pins) {
          const offset = 3 * pin.particleId;
          const blend = pin.pinWeight * particleMobility[pin.particleId];

          particlePositions[offset] +=
            (pin.restPinX + dragDelta.x - particlePositions[offset]) * blend;
          particlePositions[offset + 1] +=
            (pin.restPinY + dragDelta.y - particlePositions[offset + 1]) *
            blend;
          particlePositions[offset + 2] +=
            (pin.restPinZ + dragDelta.z - particlePositions[offset + 2]) *
            blend;
        }
      }

      for (let particleId = 0; particleId < particleCount; particleId++) {
        if (particleMobility[particleId]) {
          resolveSkirtHullCollision(
            particlePositions,
            particleId * 3,
            bodyPadding + pleatClearance[particleId],
          );
        }
      }
    }

    // In the quiet tail, pressed pleats smoothly recover their gravity-loaded equilibrium.
    if (
      calmEquilibriumPose &&
      !isExternallyForced &&
      awakeRemainingSeconds < 0.24
    ) {
      const remainingBlend = smooth(0, 0.24, awakeRemainingSeconds);
      const previousBlend = smooth(0, 0.24, awakeRemainingSeconds + deltaTime);
      const blendMix = 1 - remainingBlend / Math.max(1e-9, previousBlend);

      for (let i = 0; i < particlePositions.length; i++) {
        particlePositions[i] +=
          (calmEquilibriumPose[i] - particlePositions[i]) * blendMix;
        previousPositions[i] +=
          (calmEquilibriumPose[i] - previousPositions[i]) * blendMix;
      }
    }
  }

  // 8. Pleat Panel Ordering & Render Mesh Normal Flush:
  // Keeps successive pleat faces in monotonic circumferential order so folded edges never flip.
  const hemSegments = skirtColumns;
  const rowStride = hemSegments + 1;

  const hemAzimuths = new Float64Array(rowStride);
  const waistAzimuths = new Float64Array(rowStride);

  const computeAzimuth = (x, z) => Math.atan2(x, z - dressHull.centerZ);

  function unwrapAngleNear(angleValue, referenceAngle) {
    return angleValue + TAU * Math.round((referenceAngle - angleValue) / TAU);
  }

  for (let colIdx = 0; colIdx <= hemSegments; colIdx++) {
    const offset = (skirtPositionAttr.count - rowStride + colIdx) * 3;
    waistAzimuths[colIdx] = unwrapAngleNear(
      computeAzimuth(
        renderRestPositions[offset],
        renderRestPositions[offset + 2],
      ),
      (colIdx / hemSegments) * TAU,
    );
  }

  function resolvePleatPanelOrdering(vertexBuffer) {
    for (let colIdx = 0; colIdx < hemSegments; colIdx++) {
      const offset = 3 * colIdx;
      hemAzimuths[colIdx] = unwrapAngleNear(
        computeAzimuth(vertexBuffer[offset], vertexBuffer[offset + 2]),
        waistAzimuths[colIdx],
      );
    }

    // Pairwise angular separation wraps across the back seam just like yarn constraints.
    for (let pass = 0; pass < 6; pass++) {
      for (let colIdx = 0; colIdx < hemSegments; colIdx++) {
        const nextCol = (colIdx + 1) % hemSegments;
        const seamWrap = nextCol === 0 ? TAU : 0;

        const minGap =
          0.24 * (waistAzimuths[colIdx + 1] - waistAzimuths[colIdx]);
        const overlap =
          minGap - (hemAzimuths[nextCol] + seamWrap - hemAzimuths[colIdx]);

        if (overlap > 0) {
          hemAzimuths[colIdx] -= overlap * 0.5;
          hemAzimuths[nextCol] += overlap * 0.5;
        }
      }
    }

    const seamEndAngle = hemAzimuths[0] + TAU;

    for (let colIdx = 1; colIdx < hemSegments; colIdx++) {
      hemAzimuths[colIdx] = clamp(
        hemAzimuths[colIdx],
        hemAzimuths[colIdx - 1] + 0.0007,
        seamEndAngle - (hemSegments - colIdx) * 0.0007,
      );
    }

    hemAzimuths[hemSegments] = seamEndAngle;

    for (let colIdx = 0; colIdx <= hemSegments; colIdx++) {
      const topSeamOffset = 3 * (skirtPositionAttr.count - rowStride + colIdx);

      vertexBuffer[topSeamOffset] = renderRestPositions[topSeamOffset];
      vertexBuffer[topSeamOffset + 1] = renderRestPositions[topSeamOffset + 1];
      vertexBuffer[topSeamOffset + 2] = renderRestPositions[topSeamOffset + 2];

      const topY = vertexBuffer[topSeamOffset + 1];
      let yCeiling = topY - 0.003;

      for (
        let offset = topSeamOffset - rowStride * 3;
        offset >= 0;
        offset -= rowStride * 3
      ) {
        const clampedY = Math.min(vertexBuffer[offset + 1], yCeiling);
        const waistBlend = smooth(2.96, topY, clampedY);

        const columnAzimuth =
          hemAzimuths[colIdx] +
          (waistAzimuths[colIdx] - hemAzimuths[colIdx]) * waistBlend;
        const radialDist = Math.hypot(
          vertexBuffer[offset],
          vertexBuffer[offset + 2] - dressHull.centerZ,
        );

        vertexBuffer[offset] = Math.sin(columnAzimuth) * radialDist;
        vertexBuffer[offset + 1] = clampedY;
        vertexBuffer[offset + 2] =
          dressHull.centerZ + Math.cos(columnAzimuth) * radialDist;

        resolveSkirtHullCollision(
          vertexBuffer,
          offset,
          0.016 + renderPleatClearances[offset / 3],
        );
        yCeiling = clampedY - 0.003;
      }
    }
  }

  /**
   * Skins coarse Verlet displacements to the high-resolution skirt render geometry
   * and recomputes smooth vertex normals, hem facing, and leg shadow projection.
   */
  function flushSkirtGeometry() {
    if (!geometryDirty) return;
    geometryDirty = false;

    const vertexArray = skirtPositionAttr.array;

    for (let vertexId = 0; vertexId < skirtPositionAttr.count; vertexId++) {
      const renderOffset = 3 * vertexId;
      let posX = renderRestPositions[renderOffset];
      let posY = renderRestPositions[renderOffset + 1];
      let posZ = renderRestPositions[renderOffset + 2];

      for (let bindSlot = 0; bindSlot < 4; bindSlot++) {
        const simOffset = renderBindIndices[4 * vertexId + bindSlot] * 3;
        const weight = renderBindWeights[4 * vertexId + bindSlot];

        posX +=
          (particlePositions[simOffset] - restPositions[simOffset]) * weight;
        posY +=
          (particlePositions[simOffset + 1] - restPositions[simOffset + 1]) *
          weight;
        posZ +=
          (particlePositions[simOffset + 2] - restPositions[simOffset + 2]) *
          weight;
      }

      vertexArray[renderOffset] = posX;
      vertexArray[renderOffset + 1] = posY;
      vertexArray[renderOffset + 2] = posZ;
    }

    resolvePleatPanelOrdering(vertexArray);

    skirtPositionAttr.needsUpdate = true;
    skirtGeometry.computeVertexNormals();
    closeNormalSeam(skirtGeometry, skirtColumns, skirtRows);

    skirtGeometry.computeBoundingSphere();
    updateHemFacing(skirtPositionAttr);
    updateEdgeShadow(skirtPositionAttr, skirtColumns);
  }

  // Pre-drape under gravity once so the first frame starts in gravity-loaded equilibrium.
  for (let prestep = 0; prestep < 208; prestep++) {
    stepSkirtPhysics(PHYSICS_CONFIG.substepDt, null, 0, 0);
  }

  calmEquilibriumPose = particlePositions.slice();
  awakeRemainingSeconds = 0;
  geometryDirty = true;

  function resetSkirtSimulation() {
    activePinch = null;
    particlePositions.set(calmEquilibriumPose);
    previousPositions.set(calmEquilibriumPose);
    awakeRemainingSeconds = 0;
    geometryDirty = true;
  }

  function wakeSimulation(durationSeconds = PHYSICS_CONFIG.sleepWakeDuration) {
    awakeRemainingSeconds = Math.max(awakeRemainingSeconds, durationSeconds);
  }

  flushSkirtGeometry();

  return {
    beginPinch,
    step: stepSkirtPhysics,
    flush: flushSkirtGeometry,
    reset: resetSkirtSimulation,
    wake: wakeSimulation,
    getPinchWorldPosition,
    get pinch() {
      return activePinch;
    },
    get active() {
      return awakeRemainingSeconds > 0;
    },
    releasePinch() {
      if (activePinch) awakeRemainingSeconds = PHYSICS_CONFIG.sleepWakeDuration;
      activePinch = null;
    },
  };
})();

// Unloaded skin relaxes a little inside an opening. The stretched stitches at its

// perimeter sit higher, on their own mesh, so a grazing view has real parallax.

const reliefWidth = 256,
  reliefHeight = 384;

const reliefCanvas = document.createElement("canvas");

reliefCanvas.width = reliefWidth;
reliefCanvas.height = reliefHeight;

const reliefContext = reliefCanvas.getContext("2d", {
  willReadFrequently: true,
});

function openingField(mask) {
  const W = reliefWidth,
    H = reliefHeight;

  reliefContext.drawImage(mask, 0, 0, W, H);

  const pixels = reliefContext.getImageData(0, 0, W, H).data,
    field = new Float32Array(W * H);

  for (let i = 0; i < field.length; i++) {
    const lost = 1 - pixels[4 * i + 1] / 255;
    field[i] = lost * lost;
  }

  // The stocking wraps at the rear seam. Filter horizontally with periodic boundaries.

  const temp = new Float32Array(field.length);

  for (const radius of [2, 3, 3]) {
    const n = 2 * radius + 1;

    for (let y = 0; y < H; y++) {
      const row = y * W;
      let sum = 0;

      for (let j = -radius; j <= radius; j++) sum += field[row + ((j + W) % W)];

      for (let x = 0; x < W; x++) {
        temp[row + x] = sum / n;
        sum +=
          field[row + ((x + radius + 1) % W)] -
          field[row + ((x - radius + W) % W)];
      }
    }

    for (let x = 0; x < W; x++) {
      let sum = 0;

      for (let j = -radius; j <= radius; j++)
        sum += temp[Math.max(0, j) * W + x];

      for (let y = 0; y < H; y++) {
        field[y * W + x] = sum / n;

        sum +=
          temp[Math.min(H - 1, y + radius + 1) * W + x] -
          temp[Math.max(0, y - radius) * W + x];
      }
    }
  }

  return field;
}

function openAt(field, u, v) {
  if (!field) return 0;

  const W = reliefWidth,
    H = reliefHeight;

  const x = (u - Math.floor(u)) * W - 0.5,
    y = clamp((1 - v) * H - 0.5, 0, H - 1);

  const col = Math.floor(x),
    row = Math.floor(y),
    i = (col + W) % W,
    k = (i + 1) % W;

  const fx = x - col,
    fy = y - row,
    a = row * W,
    b = Math.min(row + 1, H - 1) * W;

  const top = field[a + i] + (field[a + k] - field[a + i]) * fx;

  return clamp(
    top + (field[b + i] + (field[b + k] - field[b + i]) * fx - top) * fy,
    0,
    1,
  );
}

function updateTearRelief(leg) {
  const field = leg.holes.length ? openingField(leg.mask) : null;

  const skin = leg.skin.geometry,
    cloth = leg.cloth.geometry,
    visible = cloth.attributes.position.array;

  const p = skin.attributes.position.array,
    uv = cloth.attributes.uv;

  for (let row = 0; row <= leg.V; row++) {
    const v = row / leg.V;

    for (let col = 0; col <= leg.U; col++) {
      const id = row * (leg.U + 1) + col,
        k = 3 * id;

      // Only the fitted leg has a matching skin vertex. The sewn rise spans

      // the briefs and must not emboss its damage into the inner garment.

      const contact = 1 - smooth(2.94, 3.1, v * torsoHeight);

      const open = contact * openAt(field, uv.getX(id), uv.getY(id));

      const rx = leg.baseCloth[k] - leg.baseSkin[k],
        rz = leg.baseCloth[k + 2] - leg.baseSkin[k + 2];

      const radius = Math.hypot(rx, rz) || 1,
        skinRise = 0.01 * open;

      const looseEdge = 0.012 * 4 * open * (1 - open);

      leg.calmSkin[k] = leg.baseSkin[k] + (skinRise * rx) / radius;
      leg.calmSkin[k + 2] = leg.baseSkin[k + 2] + (skinRise * rz) / radius;

      const travel = leg.poseRows[row],
        dx = travel[0] * leg.poseAmount,
        dz = travel[1] * leg.poseAmount;

      p[k] = leg.calmSkin[k] + dx;
      p[k + 2] = leg.calmSkin[k + 2] + dz;

      for (const offset of [0, 2]) {
        const d = (offset === 0 ? rx : rz) / radius;

        leg.calmRest[k + offset] =
          leg.baseCloth[k + offset] + d * (skinRise + looseEdge);

        const rest = leg.calmRest[k + offset] + (offset === 0 ? dx : dz);

        visible[k + offset] += rest - leg.rest[k + offset];
        leg.rest[k + offset] = rest;
      }
    }
  }

  for (const geom of [skin, cloth]) {
    geom.attributes.position.needsUpdate = true;
    geom.computeVertexNormals();

    closeNormalSeam(geom, leg.U, leg.V);
    geom.computeBoundingSphere();
  }

  for (let j = 0; j < leg.colliders.length; j++) {
    const row = leg.colliders[j],
      v = j / (leg.colliders.length - 1);

    const contact = 1 - smooth(2.94, 3.1, v * torsoHeight);

    for (let k = 0; k < row.radial.length; k++)
      row.radial[k] = row.base[k] + 0.01 * contact * openAt(field, row.u[k], v);
  }

  joinKnitNormals(joinedStitches);
}

// Render the actual damaged yarn from the softbox's direction. Sampling the depth

// and coverage separately preserves partial transmission through fine surviving strands.

const yarnShadows = (() => {
  const size = 1024;

  const makeTarget = () =>
    new THREE.WebGLRenderTarget(size, size, {
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,

      depthTexture: new THREE.DepthTexture(size, size, THREE.UnsignedIntType),
      generateMipmaps: false,
    });

  const maps = [];

  const eye = new THREE.OrthographicCamera(-2.2, 2.2, 2.2, -2.2, 0.25, 9);

  const matrix = new THREE.Matrix4(),
    direction = new THREE.Vector3(),
    last = new THREE.Vector3(0, 0, 0);

  const inverseBody = new THREE.Quaternion(),
    focus = new THREE.Vector3(0, 2.05, 0);

  const versions = legs.map(() => [-1, -1]);

  for (const leg of legs) {
    const target = makeTarget(),
      casters = new THREE.Scene();
    maps.push({ target, casters });

    const { patterned, denier, yarnTile, yarnRepeat } = leg.uniforms;

    const m = new THREE.ShaderMaterial({
      uniforms: {
        coverage: { value: leg.texture },
        patterned,
        denier,
        yarnTile,
        yarnRepeat,
      },
      side: THREE.DoubleSide,

      vertexShader: `
        attribute float stretch;
        attribute vec3 riseWeave;
        varying float extension;
        varying vec3 riseChart;
        varying vec2 yarnUv;

        void main() {
          extension = stretch;
          riseChart = riseWeave;
          yarnUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,

      fragmentShader:
        openWeave +
        `
        varying float extension;
        varying vec2 yarnUv;
        uniform sampler2D coverage;

        void main() {
          float a = texture2D(coverage, yarnUv).r;
          if (a < 0.018) discard;

          vec2 stepUv = vec2(5.0 / 1024.0, 5.0 / 1536.0);
          float neighbor = min(
            min(
              texture2D(coverage, yarnUv + vec2(stepUv.x, 0.0)).g,
              texture2D(coverage, yarnUv - vec2(stepUv.x, 0.0)).g
            ),
            min(
              texture2D(coverage, yarnUv + vec2(0.0, stepUv.y)).g,
              texture2D(coverage, yarnUv - vec2(0.0, stepUv.y)).g
            )
          );

          float frayed = a * (1.0 - smoothstep(0.06, 0.76, neighbor));
          float retained = fiberRetention(extension);
          float fiber = patterned > 0.5 ? openCoverage(yarnUv) : 1.0;

          gl_FragColor = vec4(
            vec2(a * fiber, frayed * mix(fiber, 1.0, 0.24)) *
              mix(retained, sqrt(retained), patterned * 0.40),
            0.0,
            1.0
          );
        }
      `,
    });

    const caster = new THREE.Mesh(leg.cloth.geometry, m);
    caster.frustumCulled = false;
    casters.add(caster);

    Object.assign(leg.skin.material.uniforms, {
      yarnLightMatrix: { value: matrix },
      yarnDepth: { value: target.depthTexture },
      yarnCoverage: { value: target.texture },
    });
  }

  const extraCasters = [];

  function renderShadow(force = false) {
    if (!shadowState.stockingYarnShadow) {
      if (versions[0][0] !== -2) {
        for (const { target } of maps) {
          renderer.setRenderTarget(target);
          renderer.setClearColor(0x000000, 0);
          renderer.clear(true, true, false);
        }
        renderer.setRenderTarget(null);
        versions.forEach((v, idx) => {
          versions[idx] = [-2, -2, -2, -2];
        });
      }
      return;
    }

    direction
      .set(-0.73, 0.52, 0.87)
      .normalize()
      .applyQuaternion(inverseBody.copy(body.quaternion).invert());

    let changed = force || direction.distanceToSquared(last) > 0.000018;

    for (let i = 0; i < legs.length; i++) {
      const leg = legs[i],
        p = leg.cloth.geometry.attributes.position.version,
        t = leg.texture.version;

      if (
        versions[i][0] !== p ||
        versions[i][1] !== t ||
        versions[i][2] !== fabric.color ||
        versions[i][3] !== fabric.denier
      ) {
        changed = true;
        versions[i] = [p, t, fabric.color, fabric.denier];
      }
    }

    for (const entry of extraCasters) {
      const nextVis = entry.mesh.visible && Boolean(entry.mesh.parent);
      const nextVer = entry.coverage.value?.version ?? -1;
      if (entry.caster.visible !== nextVis || entry.lastVersion !== nextVer) {
        entry.caster.visible = nextVis;
        entry.lastVersion = nextVer;
        changed = true;
      }
    }

    if (!changed) return;

    last.copy(direction);
    eye.position.copy(focus).addScaledVector(direction, 5);
    eye.lookAt(focus);
    eye.updateMatrixWorld();

    matrix.multiplyMatrices(eye.projectionMatrix, eye.matrixWorldInverse);

    for (const { target, casters } of maps) {
      renderer.setRenderTarget(target);
      renderer.render(casters, eye);
    }

    renderer.setRenderTarget(null);
  }

  renderShadow.addCaster = (legIndex, mesh, layerUniforms) => {
    const entry = maps[legIndex];
    if (!entry) return;
    const shadowMat = new THREE.ShaderMaterial({
      uniforms: {
        coverage: layerUniforms.integrity,
        patterned: layerUniforms.patterned,
        denier: layerUniforms.denier,
        yarnTile: layerUniforms.yarnTile,
        yarnRepeat: layerUniforms.yarnRepeat,
      },
      side: THREE.DoubleSide,
      vertexShader: `
        attribute float stretch;
        attribute vec3 riseWeave;
        varying float extension;
        varying vec3 riseChart;
        varying vec2 yarnUv;

        void main() {
          extension = stretch;
          riseChart = riseWeave;
          yarnUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader:
        openWeave +
        `
        varying float extension;
        varying vec2 yarnUv;
        uniform sampler2D coverage;

        void main() {
          float a = texture2D(coverage, yarnUv).r;
          if (a < 0.018) discard;
          float retained = fiberRetention(extension);
          float fiber = patterned > 0.5 ? openCoverage(yarnUv) : 1.0;
          gl_FragColor = vec4(
            vec2(a * fiber, 0.0) * mix(retained, sqrt(retained), patterned * 0.40),
            0.0,
            1.0
          );
        }
      `,
    });
    const caster = new THREE.Mesh(mesh.geometry, shadowMat);
    caster.frustumCulled = false;
    entry.casters.add(caster);
    extraCasters.push({
      mesh,
      caster,
      coverage: layerUniforms.integrity,
      lastVersion: -1,
    });
  };

  return renderShadow;
})();

let customNetLayerCount = 0;

/**
 * Spawns a custom offset garment/sock layer around a mannequin leg using the
 * exact `grid` + `legPoint` + `stockingShader` + `yarnShadows` pipeline, with a
 * paintable 2D CanvasTexture wired to the Studio's Texture Slot & Paint Canvas.
 */
function createCustomNetLayer({
  legIndex = 0,
  minV = 0.03,
  maxV = 0.42,
  offset = 0.014,
  netPattern = true,
  label = "CustomNetSock",
} = {}) {
  const leg = legs[legIndex] || legs[0];
  customNetLayerCount += 1;

  const U = leg.U;
  const V = 48;
  const geom = grid(
    U,
    V,
    (u, vNorm) => {
      const v = THREE.MathUtils.lerp(minV, maxV, vNorm);
      return legPoint(u, v, leg.side, offset);
    },
    leg.side,
  );

  const count = geom.attributes.position.count;
  geom.setAttribute(
    "stretch",
    new THREE.BufferAttribute(new Float32Array(count), 1),
  );
  geom.setAttribute(
    "riseWeave",
    new THREE.BufferAttribute(new Float32Array(count * 3), 3),
  );

  const canvas = document.createElement("canvas");
  canvas.width = 512;
  canvas.height = 512;
  const ctx = canvas.getContext("2d");

  if (netPattern) {
    // Draw a crisp diamond fishnet pattern directly onto the editable mask canvas
    ctx.fillStyle = "#000000";
    ctx.fillRect(0, 0, 512, 512);
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 5;
    const step = 32;
    for (let i = -512; i < 1024; i += step) {
      ctx.beginPath();
      ctx.moveTo(i, 0);
      ctx.lineTo(i + 512, 512);
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(i, 512);
      ctx.lineTo(i + 512, 0);
      ctx.stroke();
    }
    // Top cuff band
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, 512, 22);
  } else {
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, 512, 512);
  }

  const maskTex = new THREE.CanvasTexture(canvas);
  maskTex.wrapS = THREE.RepeatWrapping;
  maskTex.anisotropy = Math.min(renderer.capabilities.getMaxAnisotropy(), 4);

  const layerUniforms = {
    edgeTexture: { value: edgeTexture },
    integrity: { value: maskTex },
    ivory: { value: 0 },
    silkPhase: silkLightPhase,
    patterned: { value: 1 },
    yarnTile: { value: wardrobe.stockings[2].map },
    yarnRepeat: { value: new THREE.Vector2(1, 1) },
    denier: { value: 30 },
  };

  const mat = surfaceMaterial(stockingShader, layerUniforms, {
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    forceSinglePass: false,
  });

  const mesh = new THREE.Mesh(geom, mat);
  mesh.name = `${label} #${customNetLayerCount}`;
  body.add(mesh);

  yarnShadows.addCaster(legIndex, mesh, layerUniforms);
  yarnShadows(true);

  return mesh;
}

clothSound.setFabric(fabric);

const $ = (s) => document.querySelector(s);

const stage = $("#stage"),
  hint = $("#grabHint"),
  ray = new THREE.Raycaster(),
  screenPoint = new THREE.Vector2();

const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;

let angle = 0,
  view = 0,
  camHeight = 2.78,
  activeStockingGrab = null,
  activePointer = null,
  keyboard = false,
  interacted = false;

const cameraFocus = new THREE.Vector3();

let overviewHeight = 4.0,
  zoomFactor = 1;

let goalAngle = 0,
  pitch = 0.01,
  goalPitch = 0.01,
  orbit = null,
  dressPinned = false;

let lastFrameTimestampMs = 0,
  totalElapsedSeconds = 0,
  physicsAccumulator = 0,
  fabricTension = 0,
  lastMeter = -1,
  toastTimer;

/** Damped spring state tracking mannequin torso sway induced by pulling fabric. */
const mannequinSway = { x: 0, y: 0, velocityX: 0, velocityY: 0 };

const clothMeshes = legs.map((l) => l.cloth);

const projectPoint = new THREE.Vector3(),
  dragPlane = new THREE.Plane(),
  planeNormal = new THREE.Vector3(),
  onPlane = new THREE.Vector3();

function positionCamera() {
  // Keep the upper opening beyond the frame, including a pitched inspection

  // from the side or a pan whose focus lies in front of the body.

  const along =
      cameraFocus.x * Math.sin(angle) + cameraFocus.z * Math.cos(angle),
    s = Math.sin(pitch);

  const top =
    torsoMeshTop -
    0.032 -
    (camHeight * 0.5 + 0.6 * Math.abs(s) - along * s) / Math.cos(pitch);

  cameraFocus.y = Math.min(cameraFocus.y, torsoFrameTop - camHeight * 0.5, top);

  camera.position
    .set(
      Math.sin(angle) * 7 * Math.cos(pitch),
      7 * Math.sin(pitch),
      Math.cos(angle) * 7 * Math.cos(pitch),
    )
    .add(cameraFocus);

  camera.lookAt(cameraFocus);
  camera.updateMatrixWorld();

  const rightIsNear = 0.78 * Math.sin(angle) + 0.1 * Math.cos(angle) > 0;

  legs[0].cloth.renderOrder = rightIsNear ? 1 : 2;
  legs[1].cloth.renderOrder = rightIsNear ? 2 : 1;

  if (!interacted) {
    const p = body
      .localToWorld(projectPoint.copy(legPoint(0.59, 0.565, 1, 0.01)))
      .project(camera);

    hint.style.left = ((p.x + 1) * stage.clientWidth) / 2 + "px";
    hint.style.top = ((1 - p.y) * stage.clientHeight) / 2 + "px";
  }
}

function constrainFocus() {
  const restY = torsoFrameTop - overviewHeight * 0.5;

  if (zoomFactor === 1) {
    cameraFocus.set(0, restY, 0);
    return;
  }

  const travel = (overviewHeight - camHeight) * 0.5;

  cameraFocus.y = clamp(
    cameraFocus.y,
    Math.max(0.13 + camHeight * 0.5, restY - travel * 1.35),
    Math.min(torsoFrameTop - camHeight * 0.5, restY + travel * 1.35),
  );

  const lateral = Math.hypot(cameraFocus.x, cameraFocus.z);

  if (lateral > 1.36) {
    cameraFocus.x *= 1.36 / lateral;
    cameraFocus.z *= 1.36 / lateral;
  }
}

function updateLens() {
  const aspect = stage.clientWidth / Math.max(1, stage.clientHeight);

  camHeight = overviewHeight / zoomFactor;
  constrainFocus();

  camera.left = (-camHeight * aspect) / 2;
  camera.right = -camera.left;
  camera.top = camHeight / 2;
  camera.bottom = -camera.top;

  camera.updateProjectionMatrix();
  positionCamera();
}

function resize() {
  const w = stage.clientWidth,
    h = stage.clientHeight;

  overviewHeight = clamp(
    2.28 / (w / Math.max(1, h)),
    3.96,
    torsoFrameTop - 0.16,
  );

  renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
  renderer.setSize(w, h, false);
  updateLens();
}

new ResizeObserver(resize).observe(stage);
resize();

// Handle an intentional tap immediately after a swipe, when the browser may suppress click.

// Native clicks also cover mouse, assistive technology and keyboard activation.

function onTap(button, action) {
  let start = null;

  button.addEventListener("click", action);

  button.addEventListener(
    "touchstart",
    (e) => {
      const p = e.touches[0];
      start = e.touches.length === 1 ? [p.clientX, p.clientY] : null;
    },
    { passive: true },
  );

  button.addEventListener("touchcancel", () => {
    start = null;
  });

  button.addEventListener(
    "touchend",
    (e) => {
      const p = e.changedTouches[0],
        origin = start;
      start = null;

      if (
        !origin ||
        Math.hypot(p.clientX - origin[0], p.clientY - origin[1]) > 8
      )
        return;

      e.preventDefault();
      action();
    },
    { passive: false },
  );
}

const materials = $("#materialPanel"),
  materialsButton = $("#materials");

onTap(materialsButton, () => {
  if (materials.open) {
    materials.close();
    return;
  }

  setZoomPanel(false);
  materials.show();
  materialsButton.setAttribute("aria-expanded", "true");
});

materials.addEventListener("close", () =>
  materialsButton.setAttribute("aria-expanded", "false"),
);

window.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && materials.open && !$("#guide").open) {
    materials.close();
    materialsButton.focus();
  }
});

const zoomPanel = $("#zoomPanel"),
  zoomSlider = $("#magnification"),
  zoomButton = $("#zoom");

function setZoomPanel(open) {
  zoomPanel.hidden = !open;
  zoomButton.setAttribute("aria-expanded", String(open));
}

onTap(zoomButton, () => {
  if (materials.open) materials.close();
  setZoomPanel(zoomPanel.hidden);
  if (!zoomPanel.hidden) zoomSlider.focus({ preventScroll: true });
});

document.addEventListener("pointerdown", (e) => {
  if (
    !zoomPanel.hidden &&
    !zoomPanel.contains(e.target) &&
    !zoomButton.contains(e.target)
  )
    setZoomPanel(false);
});

window.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !zoomPanel.hidden) {
    setZoomPanel(false);
    zoomButton.focus();
  }
});

const inspectRay = new THREE.Raycaster(),
  inspectPlane = new THREE.Plane(),
  screenRight = new THREE.Vector3(),
  screenUp = new THREE.Vector3();

const inspectables = [
  upperBody,
  yoke,
  pelvicSaddle,
  waistband,
  skirt,
  hemFacing,
  modalBriefs,
  ...clothMeshes,
];

function zoomAnchor(x, y) {
  const r = canvas.getBoundingClientRect(),
    ndc = new THREE.Vector2(
      ((x - r.left) * 2) / r.width - 1,
      1 - ((y - r.top) * 2) / r.height,
    );

  inspectRay.setFromCamera(ndc, camera);

  const hit = inspectRay.intersectObjects(inspectables, false)[0];

  if (hit) return hit.point;

  inspectPlane.setFromNormalAndCoplanarPoint(
    camera.getWorldDirection(new THREE.Vector3()),
    cameraFocus,
  );

  return (
    inspectRay.ray.intersectPlane(inspectPlane, new THREE.Vector3()) ||
    cameraFocus.clone()
  );
}

function placeZoom(factor, anchor, x, y) {
  const r = canvas.getBoundingClientRect();

  zoomFactor = clamp(factor, 1, 8);

  const span = overviewHeight / zoomFactor;

  screenRight.setFromMatrixColumn(camera.matrixWorld, 0);
  screenUp.setFromMatrixColumn(camera.matrixWorld, 1);

  cameraFocus
    .copy(anchor)
    .addScaledVector(
      screenRight,
      (-(x - r.left - r.width / 2) * span) / r.height,
    )

    .addScaledVector(screenUp, ((y - r.top - r.height / 2) * span) / r.height);

  updateLens();
  zoomSlider.value = String(zoomFactor);

  const label = zoomFactor.toFixed(2) + "×";
  $("#zoomValue").textContent = label;
  zoomSlider.setAttribute("aria-valuetext", label);
}

function zoomAt(factor, x, y) {
  const r = canvas.getBoundingClientRect();
  x ??= r.left + r.width / 2;
  y ??= r.top + r.height / 2;

  placeZoom(factor, zoomAnchor(x, y), x, y);
}

zoomSlider.addEventListener("input", () => zoomAt(Number(zoomSlider.value)));

onTap($("#resetZoom"), () => {
  zoomAt(1);
  setZoomPanel(false);
  zoomButton.focus();
});

canvas.addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    if (activePointer !== null || keyboard || cameraGesture) return;

    const unit =
      e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? stage.clientHeight : 1;

    zoomAt(
      zoomFactor * Math.exp(-clamp(e.deltaY * unit, -500, 500) * 0.0019),
      e.clientX,
      e.clientY,
    );
  },
  { passive: false },
);

const garmentTabs = [$("#stockingTab"), $("#skirtTab")];

function setGarmentTab(index) {
  for (const [i, tab] of garmentTabs.entries()) {
    const selected = i === index;
    tab.setAttribute("aria-selected", String(selected));

    tab.tabIndex = selected ? 0 : -1;
    document.getElementById(tab.getAttribute("aria-controls")).hidden =
      !selected;
  }

  updateFabricLabel();
}

for (const [i, tab] of garmentTabs.entries()) {
  onTap(tab, () => setGarmentTab(i));

  tab.addEventListener("keydown", (e) => {
    const next = { ArrowLeft: 1 - i, ArrowRight: 1 - i, Home: 0, End: 1 }[
      e.key
    ];

    if (next === undefined) return;

    e.preventDefault();
    setGarmentTab(next);
    garmentTabs[next].focus();
  });
}

function updateFabricLabel() {
  const skirtSelected = garmentTabs[1].getAttribute("aria-selected") === "true";

  const choice = skirtSelected
    ? wardrobe.skirts[fabric.skirt]
    : wardrobe.stockings[fabric.color];

  $("#activeFabric").textContent = skirtSelected
    ? choice.short
    : choice.name + " · " + fabric.denier + " D";

  const swatch = document.querySelector(
    skirtSelected
      ? "[data-skirt][aria-pressed=true] canvas"
      : "[data-color][aria-pressed=true] canvas",
  );

  if (swatch) {
    const chip = materialsButton.querySelector(".chip");
    chip
      .getContext("2d")
      .drawImage(swatch, 70, 0, 120, 140, 0, 0, chip.width, chip.height);
  }
}

function syncFabric() {
  const style = wardrobe.stockings[fabric.color];

  for (const leg of legs) {
    const u = leg.uniforms;
    u.ivory.value = style.ivory;
    u.denier.value = fabric.denier;
    u.patterned.value = style.map ? 1 : 0;

    if (style.map) {
      u.yarnTile.value = style.map;
      u.yarnRepeat.value.set(...style.repeat);
    }
  }

  skirtUniforms.skirtStyle.value = fabric.skirt;

  if (wardrobe.skirts[fabric.skirt].map)
    skirtUniforms.tartanTile.value = wardrobe.skirts[fabric.skirt].map;

  for (const key of ["color", "skirt"]) {
    document
      .querySelectorAll("[data-" + key + "]")
      .forEach((b) =>
        b.setAttribute("aria-pressed", String(+b.dataset[key] === fabric[key])),
      );
  }

  for (const [el, out, unit] of [
    [$("#denier"), $("#denValue"), " D"],
    [$("#elastic"), $("#elasticValue"), "%"],
  ]) {
    out.textContent = el.value + unit;
    el.style.setProperty(
      "--fill",
      ((+el.value - el.min) / (el.max - el.min)) * 100 + "%",
    );
  }

  updateFabricLabel();
}

function paintSwatch(canvas, style, isSkirt, index) {
  const W = 360,
    H = 140;
  canvas.width = W;
  canvas.height = H;

  const ctx = canvas.getContext("2d"),
    img = ctx.createImageData(W, H);

  const tile = style.map?.image,
    texels = tile
      ?.getContext("2d")
      .getImageData(0, 0, tile.width, tile.height).data;

  const repeats = isSkirt ? [3.4, 1.35] : style.ivory ? [1.2, 0.52] : [10, 3.8];

  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const u = x / W,
        v = y / H,
        phase = u * 13 + v * 3 + 0.65 * Math.sin(u * 7 - v * 2);

      const crest = Math.cos(phase),
        shade =
          0.84 + 0.13 * crest - 0.12 * Math.max(0, Math.cos(phase + 0.7)) ** 6;

      const thread =
        2 * Math.cos(y * 2.76 + phase) +
        1.5 * Math.cos(x * 2.22 + 0.76 * Math.sin(y * 2.7));

      const p = 4 * (y * W + x);

      let t = 0;

      if (tile) {
        const tx = Math.floor(
          ((1 + u * repeats[0] + 0.035 * Math.sin(phase)) % 1) * tile.width,
        );

        const ty = Math.floor(
          ((1 + v * repeats[1] + 0.054 * Math.sin(phase + 0.5)) % 1) *
            tile.height,
        );
        t = 4 * (ty * tile.width + tx);
      }

      for (let c = 0; c < 3; c++) {
        let base;

        if (isSkirt) {
          base = tile
            ? texels[t + c]
            : index === 3
              ? [238, 237, 231][c]
              : [43, 47, 56][c];

          if (!index && Math.abs(v + 0.06 * Math.sin(phase) - 0.76) < 0.031)
            base = 185;

          if (!index && Math.abs(v + 0.06 * Math.sin(phase) - 0.88) < 0.021)
            base = 185;
        } else if (tile) {
          const coverage = texels[t] / 255,
            skin = [203, 170, 150][c],
            dye = style.ivory ? [252, 249, 242][c] : [33, 32, 38][c];

          base = skin + (dye - skin) * coverage;
        } else {
          base = style.ivory ? [238, 231, 214][c] : [53, 53, 61][c];
        }

        img.data[p + c] =
          base * shade + thread + (isSkirt ? 4 : 10) * Math.max(0, crest) ** 3;
      }

      img.data[p + 3] = 255;
    }

  ctx.putImageData(img, 0, 0);
}

function buildSwatches(container, styles, key) {
  for (const [index, style] of styles.entries()) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "swatch";
    button.dataset[key] = index;

    button.innerHTML =
      '<canvas aria-hidden="true"></canvas><span></span><i aria-hidden="true"><svg><use href="#checkIcon"/></svg></i>';

    button.querySelector("span").textContent = style.name;

    paintSwatch(button.querySelector("canvas"), style, key === "skirt", index);

    onTap(button, () => {
      fabric[key] = index;
      syncFabric();
    });
    container.append(button);
  }
}

buildSwatches($("#stockingSwatches"), wardrobe.stockings, "color");

buildSwatches($("#skirtSwatches"), wardrobe.skirts, "skirt");

for (const key of ["denier", "elastic"])
  $("#" + key).addEventListener("input", (e) => {
    fabric[key] = +e.target.value;
    syncFabric();
  });

syncFabric();

function toast(msg) {
  clearTimeout(toastTimer);
  const box = $("#toast");
  box.textContent = msg;
  box.classList.add("show");
  toastTimer = setTimeout(() => box.classList.remove("show"), 1300);
}

const meter = $(".meter");
for (let i = 0; i < 24; i++) meter.appendChild(document.createElement("i"));

function showStatus() {
  const count = legs.reduce((n, l) => n + l.holes.length, 0);

  $("#condition span").textContent =
    activeStockingGrab?.pinned || dressPinned
      ? "织物已固定"
      : skirtDrapeSimulation.pinch
        ? "裙摆受力中"
        : activeStockingGrab?.held
          ? "拉伸中"
          : count
            ? "已产生 " + count + " 处破口"
            : "织物完好";

  $("#condition").classList.toggle("damaged", !!count);

  $("#repair").hidden = !count;
  $("#undoTear").hidden = !lastTear;
}

function showTension(value) {
  const pct = Math.round(clamp(value, 0, 1) * 100);
  if (pct === lastMeter) return;
  lastMeter = pct;

  $("#strain").textContent = pct + "%";

  Array.from(meter.children).forEach(
    (el, i) =>
      (el.className =
        (i + 0.5) / 24 <= pct / 100 ? (pct > 82 ? "hot" : "on") : ""),
  );
}

function updateRay(e) {
  const rect = canvas.getBoundingClientRect();
  screenPoint.set(
    ((e.clientX - rect.left) / rect.width) * 2 - 1,
    1 - ((e.clientY - rect.top) / rect.height) * 2,
  );

  ray.setFromCamera(screenPoint, camera);
}

function hitCloth() {
  const hits = ray.intersectObjects(
    [
      skirt,
      hemFacing,
      waistband,
      upperBody,
      yoke,
      pelvicSaddle,
      modalBriefs,
      ...clothMeshes,
    ],
    false,
  );

  if (!hits.length) return null;

  const nearest = hits[0];
  if (nearest.object === hemFacing) return hemAttachment(nearest);

  if (nearest.object === skirt) return nearest;

  const leg = nearest.object.userData.leg;

  if (!leg) return { blocked: true };

  if (nearest.point.y < 0.02) return null;

  const row = clamp(
    Math.floor((1 - nearest.uv.y) * leg.mask.height),
    0,
    leg.mask.height - 1,
  );

  const col = clamp(
    Math.floor((nearest.uv.x % 1) * leg.mask.width),
    0,
    leg.mask.width - 1,
  );

  if (leg.pen.getImageData(col, row, 1, 1).data[0] < 35)
    return { blocked: true };

  return nearest;
}

// Loft a continuous, tapered glove around the pinch. Its local origin is the

// contact between the thumb pad and index pad, and +X points towards the wrist.

const glove = new THREE.Group();
scene.add(glove);
glove.visible = false;

const knitCanvas = document.createElement("canvas");
knitCanvas.width = knitCanvas.height = 64;

const knitPen = knitCanvas.getContext("2d");

knitPen.fillStyle = "#888";
knitPen.fillRect(0, 0, 64, 64);
knitPen.lineWidth = 1.5;
knitPen.strokeStyle = "#bababa";

for (let y = -8; y < 72; y += 8)
  for (let x = -8; x < 72; x += 8) {
    knitPen.beginPath();
    knitPen.moveTo(x, y);
    knitPen.quadraticCurveTo(x + 1, y + 4, x + 4, y + 6);

    knitPen.quadraticCurveTo(x + 7, y + 4, x + 8, y);
    knitPen.stroke();
  }

const knit = new THREE.CanvasTexture(knitCanvas);
knit.wrapS = knit.wrapT = THREE.RepeatWrapping;
knit.repeat.set(3, 5);

const gloveMat = new THREE.MeshStandardMaterial({
  color: 0xe2dcd0,
  roughness: 0.92,
  bumpMap: knit,
  bumpScale: 0.0008,
});

const cuffMat = new THREE.MeshStandardMaterial({
  color: 0xbab8ac,
  roughness: 1,
  bumpMap: knit,
  bumpScale: 0.001,
});

scene.add(new THREE.HemisphereLight(0xfff5e6, 0x617075, 1.28));

const taskLight = new THREE.DirectionalLight(0xfff4e6, 1.9);
taskLight.position.set(-3, 4, 4);
scene.add(taskLight);

const handJoints = [];

function gloveSection(rows, material, parent, depthScale) {
  const path = new THREE.CatmullRomCurve3(
    rows.map((r) => new THREE.Vector3(r[0], r[1], r[2])),
  );

  const geometry = grid(20, (rows.length - 1) * 5, (u, v) => {
    const p = path.getPoint(v),
      t = path.getTangent(v);

    const across = new THREE.Vector3(0, 0, 1).cross(t).normalize(),
      depth = t.clone().cross(across);

    const phase = v * (rows.length - 1),
      j = Math.min(rows.length - 2, Math.floor(phase)),
      f = phase - j;

    const radius = THREE.MathUtils.lerp(
      rows[j][3],
      rows[j + 1][3],
      f * f * (3 - 2 * f),
    );

    return p
      .addScaledVector(across, radius * Math.cos(TAU * u))
      .addScaledVector(depth, radius * depthScale * Math.sin(TAU * u));
  });

  const mesh = new THREE.Mesh(geometry, material);
  parent.add(mesh);
}

gloveSection(
  [
    [0.154, 0.025, 0.012, 0.005],
    [0.188, 0.025, 0.012, 0.061],
    [0.24, 0.018, 0.02, 0.084],

    [0.304, 0.006, 0.03, 0.078],
    [0.355, -0.004, 0.039, 0.063],
    [0.409, -0.012, 0.045, 0.053],
  ],
  gloveMat,
  glove,
  0.69,
);

function finger(rows, spread) {
  const root = new THREE.Vector3(...rows[0].slice(0, 3)),
    joint = new THREE.Group();

  joint.position.copy(root);
  glove.add(joint);
  handJoints.push({ joint, spread });

  gloveSection(
    rows.map(([x, y, z, r]) => [x - root.x, y - root.y, z - root.z, r]),
    gloveMat,
    joint,
    0.84,
  );
}

// Rounded knuckles, narrowed distal phalanges and soft pads follow the cloth.

finger(
  [
    [0.24, 0.03, 0.019, 0.039],
    [0.158, 0.065, 0.01, 0.031],
    [0.103, 0.071, 0.009, 0.027],
    [0.048, 0.041, 0.004, 0.021],
    [0.012, 0.017, 0, 0.016],
    [0, 0.01, 0, 0.003],
  ],
  -0.22,
);

finger(
  [
    [0.27, -0.012, 0.031, 0.043],
    [0.196, -0.045, 0.044, 0.034],
    [0.117, -0.058, 0.039, 0.03],
    [0.067, -0.043, 0.02, 0.023],
    [0.019, -0.015, 0.004, 0.017],
    [0.001, -0.009, 0, 0.003],
  ],
  0.25,
);

finger(
  [
    [0.24, 0.064, -0.005, 0.03],
    [0.175, 0.102, -0.012, 0.027],
    [0.115, 0.091, -0.019, 0.023],
    [0.089, 0.056, -0.015, 0.017],
    [0.105, 0.036, -0.007, 0.003],
  ],
  -0.14,
);

finger(
  [
    [0.268, 0.061, -0.035, 0.029],
    [0.217, 0.099, -0.046, 0.025],
    [0.169, 0.087, -0.058, 0.021],
    [0.15, 0.055, -0.048, 0.017],
    [0.168, 0.042, -0.032, 0.003],
  ],
  -0.11,
);

finger(
  [
    [0.292, 0.045, -0.052, 0.022],
    [0.257, 0.077, -0.067, 0.02],
    [0.218, 0.069, -0.077, 0.017],
    [0.211, 0.045, -0.067, 0.014],
    [0.226, 0.039, -0.052, 0.003],
  ],
  -0.09,
);

// The rolled cuff has a dark knit lining and a recessed opening at the wrist.

const cuffAxis = new THREE.Vector3(1, -0.14, 0.12).normalize();

const cuffRings = [
  [0.063, 0],
  [0.066, 0.004],
  [0.061, 0.042],
  [0.064, 0.047],
  [0.064, 0.052],
  [0.059, 0.055],
  [0.053, 0.052],
  [0.051, 0.04],
];

const cuff = new THREE.Mesh(
  new THREE.LatheGeometry(
    cuffRings.map(([r, v]) => new THREE.Vector2(r, v)),
    40,
  ),
  cuffMat,
);

cuff.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), cuffAxis);

cuff.position.set(0.354, -0.002, 0.038);
glove.add(cuff);

const lining = new THREE.Mesh(
  new THREE.CircleGeometry(0.053, 40),
  new THREE.MeshStandardMaterial({
    color: 0x575750,
    roughness: 1,
    side: THREE.DoubleSide,
  }),
);

lining.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), cuffAxis);

lining.position.copy(cuff.position).addScaledVector(cuffAxis, 0.038);
glove.add(lining);

const seamMat = new THREE.MeshStandardMaterial({
  color: 0xbcb4a1,
  roughness: 1,
});

for (const y of [-0.022, 0, 0.022]) {
  const curve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0.217, 0.022 + y, 0.069),
    new THREE.Vector3(0.25, 0.02 + y, 0.079),

    new THREE.Vector3(0.288, 0.014 + y, 0.081),
    new THREE.Vector3(0.322, 0.008 + y * 0.76, 0.08),
  ]);

  glove.add(
    new THREE.Mesh(
      new THREE.TubeGeometry(curve, 12, 0.0016, 5, false),
      seamMat,
    ),
  );
}

const handAxis = new THREE.Vector3(),
  handUp = new THREE.Vector3(),
  handDepth = new THREE.Vector3();

const handFrame = new THREE.Matrix4(),
  handRotation = new THREE.Quaternion(),
  handNormal = new THREE.Vector3(),
  handPull = new THREE.Vector3();

let handOpening = 1,
  handRelease = 1,
  handWasHeld = false,
  handSign = 1;

/**
 * Updates the gloved hand mesh orientation, pinch opening, and release animation
 * to follow either a held skirt pinch or a grabbed stocking vertex cluster.
 */
function poseHand(deltaTime) {
  const activeSkirtPinch = skirtDrapeSimulation.pinch;
  const isHoldingFabric = activeStockingGrab?.held || activeSkirtPinch;

  if (isHoldingFabric) {
    if (!handWasHeld) {
      handOpening = 1;
      handSign = activeSkirtPinch
        ? activeSkirtPinch.point.x >= 0
          ? 1
          : -1
        : activeStockingGrab.leg.side;
    }

    handOpening *= Math.exp(-deltaTime * 33);
    handRelease = 0;
    glove.visible = true;

    if (activeSkirtPinch) {
      skirtDrapeSimulation.getPinchWorldPosition(glove.position);
      handNormal
        .set(
          activeSkirtPinch.point.x,
          0,
          activeSkirtPinch.point.z - dressHull.centerZ,
        )
        .normalize();
      handPull.copy(activeSkirtPinch.delta);
    } else {
      const { leg, triangle, barycentric } = activeStockingGrab;
      const clothGeom = leg.cloth.geometry;
      const positionAttr = clothGeom.attributes.position;
      const normalAttr = clothGeom.attributes.normal;

      glove.position.set(0, 0, 0);
      handNormal.set(0, 0, 0);

      for (let cornerSlot = 0; cornerSlot < 3; cornerSlot++) {
        const vertexIdx = triangle[cornerSlot];
        const baryWeight = barycentric.getComponent(cornerSlot);

        glove.position.x += positionAttr.getX(vertexIdx) * baryWeight;
        glove.position.y += positionAttr.getY(vertexIdx) * baryWeight;
        glove.position.z += positionAttr.getZ(vertexIdx) * baryWeight;

        handNormal.x += normalAttr.getX(vertexIdx) * baryWeight;
        handNormal.y += normalAttr.getY(vertexIdx) * baryWeight;
        handNormal.z += normalAttr.getZ(vertexIdx) * baryWeight;
      }

      body.localToWorld(glove.position);
      handNormal.normalize();
      handPull.copy(activeStockingGrab.target);
    }

    handNormal.applyQuaternion(body.quaternion);
    handPull.applyQuaternion(body.quaternion);

    handAxis
      .set(
        Math.cos(angle) * handSign * 0.47,
        -0.14,
        -Math.sin(angle) * handSign * 0.47,
      )
      .addScaledVector(handNormal, 0.75)
      .addScaledVector(handPull, 1.6)
      .normalize();

    handDepth.set(Math.sin(angle), 0.06, Math.cos(angle));

    handUp.crossVectors(handDepth, handAxis).multiplyScalar(handSign);

    if (handUp.lengthSq() < 0.008) handUp.set(0, 1, 0);

    handUp.normalize();
    handDepth
      .crossVectors(handAxis, handUp)
      .multiplyScalar(handSign)
      .normalize();

    handUp
      .crossVectors(handDepth, handAxis)
      .multiplyScalar(handSign)
      .normalize();

    handFrame.makeBasis(
      handPull.copy(handAxis).multiplyScalar(handSign),
      handUp,
      handDepth,
    );

    handRotation.setFromRotationMatrix(handFrame);

    if (!handWasHeld) glove.quaternion.copy(handRotation);
    else glove.quaternion.slerp(handRotation, 1 - Math.exp(-deltaTime * 18));

    glove.scale.set(handSign, 1, 1);
  } else if (handRelease < 1) {
    handRelease = Math.min(1, handRelease + deltaTime / 0.16);
    handOpening = handRelease;

    glove.position.addScaledVector(handAxis, deltaTime * 0.72);

    const fadeScale = 1 - smooth(0.3, 1, handRelease);

    glove.scale.set(handSign * fadeScale, fadeScale, fadeScale);
    glove.visible = handRelease < 1;
  } else {
    glove.visible = false;
  }

  for (const { joint, spread } of handJoints) {
    joint.rotation.z = spread * handOpening;
  }

  handWasHeld = !!isHoldingFabric;
}

/**
 * Clears the currently active stocking grab patch and restores vertex rest
 * positions, zero strain attributes, and smooth seam normals.
 */
function resetStockingPatch() {
  if (!activeStockingGrab) return;

  for (const leg of activeStockingGrab.meshLegs) {
    const clothGeom = leg.cloth.geometry;

    clothGeom.attributes.stretch.array.fill(0);
    clothGeom.attributes.stretch.needsUpdate = true;

    clothGeom.attributes.position.array.set(leg.rest);
    clothGeom.attributes.position.needsUpdate = true;

    clothGeom.computeVertexNormals();
    closeNormalSeam(clothGeom, leg.U, leg.V);
  }

  joinKnitNormals(joinedStitches);

  if (!activeStockingGrab.rise && activeStockingGrab.leg.holes.length) {
    const leg = activeStockingGrab.leg;
    const skinGeom = leg.skin.geometry;
    const skinPositions = skinGeom.attributes.position.array;

    for (const node of activeStockingGrab.nodes) {
      const offset = node.index * 3;
      const poseOffset = leg.poseRows[node.row];

      skinPositions[offset] =
        leg.calmSkin[offset] + poseOffset[0] * leg.poseAmount;
      skinPositions[offset + 2] =
        leg.calmSkin[offset + 2] + poseOffset[1] * leg.poseAmount;

      if (node.index % (leg.U + 1) === 0) {
        skinPositions[offset + leg.U * 3] = skinPositions[offset];
        skinPositions[offset + leg.U * 3 + 2] = skinPositions[offset + 2];
      }
    }

    skinGeom.attributes.position.needsUpdate = true;
    skinGeom.computeVertexNormals();
    closeNormalSeam(skinGeom, leg.U, leg.V);
  }

  activeStockingGrab = null;
  glove.visible = false;
}

/**
 * Breadth-first graph traversal around a picked hip/rise stitch, collecting a
 * continuous deformable patch spanning joined left/right leg meshes.
 */
function collectHipRisePatch(leg, triangle, barycentric, localContact) {
  const anchorVertex =
    triangle[
      barycentric.x >= barycentric.y && barycentric.x >= barycentric.z
        ? 0
        : barycentric.y >= barycentric.z
          ? 1
          : 2
    ];

  const queue = [leg.riseIds[anchorVertex]];
  const visitedStitches = new Set(queue);
  const stitchToNodeIndex = new Map();
  const nodes = [];
  const meshLegs = new Set();

  for (let queueCursor = 0; queueCursor < queue.length; queueCursor++) {
    const stitchId = queue[queueCursor];
    const stitch = riseStitches[stitchId];
    const primaryCopy = stitch.copies[0];

    const restCoords = primaryCopy.leg.rest;
    const coordOffset = 3 * primaryCopy.index;

    const normalizedDist = Math.hypot(
      (restCoords[coordOffset] - localContact.x) / 0.68,
      (restCoords[coordOffset + 1] - localContact.y) / 0.73,
      (restCoords[coordOffset + 2] - localContact.z) / 0.68,
    );

    if (normalizedDist >= 1) continue;

    for (const neighborId of stitch.adjacent) {
      if (!visitedStitches.has(neighborId)) {
        visitedStitches.add(neighborId);
        queue.push(neighborId);
      }
    }

    if (restCoords[coordOffset + 1] >= tightsTop - 0.012) continue;

    const normalAttr = primaryCopy.leg.cloth.geometry.attributes.normal;

    stitchToNodeIndex.set(stitchId, nodes.length);

    nodes.push({
      id: stitchId,
      index: primaryCopy.index,
      leg: primaryCopy.leg,
      copies: stitch.copies,
      row: Math.floor(primaryCopy.index / (leg.U + 1)),

      weight: (1 - normalizedDist) ** 2.35,
      loadWeight: (1 - normalizedDist) ** 1.35,
      nx: normalAttr.getX(primaryCopy.index),
      ny: normalAttr.getY(primaryCopy.index),
      nz: normalAttr.getZ(primaryCopy.index),

      dx: 0,
      dy: 0,
      dz: 0,
      vx: 0,
      vy: 0,
      vz: 0,
    });

    for (const copy of stitch.copies) meshLegs.add(copy.leg);
  }

  for (const node of nodes) {
    node.neighbors = Array.from(riseStitches[node.id].adjacent, (id) =>
      stitchToNodeIndex.get(id),
    ).filter((idx) => idx !== undefined);
  }

  return {
    nodes,
    meshLegs: [...meshLegs],
    anchorIndex: anchorVertex * 3,
    rise: true,
    contactFaces: [],
  };
}

/**
 * Initiates a stocking or hip-rise grab from a raycast hit point & triangle.
 */
function beginStockingGrab(leg, uv, worldPoint, face) {
  const localContact = body.worldToLocal(worldPoint.clone());
  const triangle = [face.a, face.b, face.c];

  const corners = triangle.map((vertexId) =>
    new THREE.Vector3().fromBufferAttribute(
      leg.cloth.geometry.attributes.position,
      vertexId,
    ),
  );

  const barycentric = new THREE.Vector3();
  THREE.Triangle.getBarycoord(localContact, ...corners, barycentric);

  resetStockingPatch();

  interacted = true;
  hint.classList.add("gone");
  clothSound.begin();

  const patch =
    localContact.y > 2.72
      ? collectHipRisePatch(leg, triangle, barycentric, localContact)
      : collectLegPatch(leg, uv);

  activeStockingGrab = {
    ...patch,
    leg,
    triangle,
    barycentric,
    uv: uv.clone(),
    worldAnchor: worldPoint.clone(),
    origin: localContact,
    target: new THREE.Vector3(),
    held: true,
    age: 0,
  };

  activeStockingGrab.contactNode = activeStockingGrab.nodes.reduce(
    (bestNode, node) => (node.weight > bestNode.weight ? node : bestNode),
    activeStockingGrab.nodes[0],
  );

  activeStockingGrab.anchorRest = new THREE.Vector3().fromArray(
    leg.rest,
    activeStockingGrab.anchorIndex,
  );

  camera.getWorldDirection(planeNormal);
  dragPlane.setFromNormalAndCoplanarPoint(planeNormal, worldPoint);
  glove.visible = true;
  canvas.style.cursor = "grabbing";
  showStatus();
}

/**
 * Collects an elliptical vertex patch around `(uv)` on a single leg stocking
 * along with neighbor spring connectivity and face-collision quads.
 */
function collectLegPatch(leg, uv) {
  const { U: colCount, V: rowCount } = leg;
  const centerCol = Math.round(uv.x * colCount);
  const centerRow = Math.round(uv.y * rowCount);

  const normalAttr = leg.cloth.geometry.attributes.normal;
  const legRadius = sampleProfile(uv.y * torsoHeight, 1);

  const circumReach = Math.min(0.68, 2.6 * legRadius);
  const halfCols = Math.ceil((colCount * circumReach) / (TAU * legRadius));
  const halfRows = Math.ceil((rowCount * 0.73) / torsoHeight);

  const nodes = [];
  const vertexToNodeIndex = new Map();

  for (
    let rowIdx = Math.max(1, centerRow - halfRows);
    rowIdx <= Math.min(rowCount - 1, centerRow + halfRows);
    rowIdx++
  ) {
    for (let col = centerCol - halfCols; col <= centerCol + halfCols; col++) {
      const wrappedCol = (col + colCount) % colCount;
      const vertexIndex = rowIdx * (colCount + 1) + wrappedCol;

      if (
        rowIdx > saddleStartRow &&
        Math.abs(legAzimuth(wrappedCol / colCount, leg.side)) >
          saddleAngle + 0.00001
      ) {
        continue;
      }

      const arcDx = (col / colCount - uv.x) * TAU * legRadius;
      const heightDy = (rowIdx / rowCount - uv.y) * torsoHeight;

      const normalizedDist = Math.hypot(arcDx / circumReach, heightDy / 0.73);
      if (normalizedDist >= 1) continue;

      const pullWeight = Math.pow(Math.max(0, 1 - normalizedDist), 2.35);

      vertexToNodeIndex.set(vertexIndex, nodes.length);

      nodes.push({
        index: vertexIndex,
        weight: pullWeight,
        loadWeight: (1 - normalizedDist) ** 1.35,
        nx: normalAttr.getX(vertexIndex),
        ny: normalAttr.getY(vertexIndex),
        nz: normalAttr.getZ(vertexIndex),

        dx: 0,
        dy: 0,
        dz: 0,
        vx: 0,
        vy: 0,
        vz: 0,
        neighbors: [],
        row: rowIdx,
      });
    }
  }

  for (const node of nodes) {
    const colIdx = node.index % (colCount + 1);
    const rowStart = node.index - colIdx;

    node.neighbors = [
      rowStart + ((colIdx + colCount - 1) % colCount),
      rowStart + ((colIdx + 1) % colCount),
      node.index - colCount - 1,
      node.index + colCount + 1,
    ]
      .map((neighborVertex) => vertexToNodeIndex.get(neighborVertex))
      .filter((neighborNodeIdx) => neighborNodeIdx !== undefined);
  }

  // Samples on the live patch also constrain the interiors of long, stretched
  // triangles. Correcting only their corners would let chords cut through the knee.
  const contactFaces = [];

  for (const node of nodes) {
    const colIdx = node.index % (colCount + 1);
    const rowStart = node.index - colIdx;

    const rightVertex = rowStart + ((colIdx + 1) % colCount);
    const upperVertex = node.index + colCount + 1;
    const upperRightVertex = rightVertex + colCount + 1;

    if (
      vertexToNodeIndex.has(rightVertex) &&
      vertexToNodeIndex.has(upperVertex) &&
      vertexToNodeIndex.has(upperRightVertex)
    ) {
      contactFaces.push(
        node.index * 3,
        rightVertex * 3,
        upperVertex * 3,
        upperRightVertex * 3,
      );
    }
  }

  return {
    nodes,
    meshLegs: [leg],
    contactFaces: new Uint32Array(contactFaces),
    anchorIndex: 3 * (centerRow * (colCount + 1) + centerCol),
  };
}

function syncViewButtons() {
  document
    .querySelectorAll("[data-view]")
    .forEach((b) =>
      b.setAttribute("aria-pressed", String(+b.dataset.view === view)),
    );
}

function startOrbit(e) {
  orbit = { x: e.clientX, y: e.clientY, angle, pitch };
  goalAngle = angle;
  goalPitch = pitch;

  view = -1;
  syncViewButtons();

  canvas.style.cursor = "grabbing";
}

function capturePointer(e) {
  if (activePointer !== null || keyboard || !(e.button === 0 || e.button === 2))
    return;

  const rotate = e.button === 2 || e.shiftKey;

  if ((activeStockingGrab?.pinned || dressPinned) && !rotate) {
    releaseGrab();
    return;
  }

  goalAngle = angle;
  goalPitch = pitch;

  updateRay(e);
  const hit = rotate ? null : hitCloth();

  if (hit?.blocked) {
    e.preventDefault();
    return;
  }

  if (!hit) {
    startOrbit(e);
  } else if (hit.object === skirt) {
    resetStockingPatch();
    skirtDrapeSimulation.beginPinch(hit);
    clothSound.begin();

    camera.getWorldDirection(planeNormal);
    dragPlane.setFromNormalAndCoplanarPoint(planeNormal, hit.point);

    glove.visible = true;
    canvas.style.cursor = "grabbing";
    showStatus();
  } else {
    beginStockingGrab(hit.object.userData.leg, hit.uv, hit.point, hit.face);
  }

  canvas.classList.add("pointer-focus");
  activePointer = e.pointerId;
  canvas.setPointerCapture(e.pointerId);

  canvas.focus({ preventScroll: true });
  e.preventDefault();
}

canvas.addEventListener("contextmenu", (e) => e.preventDefault());

// A two-finger inspection owns the contact stream until every finger lifts.

const contacts = new Map();

let cameraGesture = null;

function touchFrame() {
  const [a, b] = contacts.values();

  return {
    x: (a.x + b.x) / 2,
    y: (a.y + b.y) / 2,
    distance: Math.max(6, Math.hypot(a.x - b.x, a.y - b.y)),
  };
}

function startTwoFinger() {
  const frame = touchFrame();

  cameraGesture = {
    kind: "touch",
    scale: zoomFactor,
    distance: frame.distance,
    anchor: zoomAnchor(frame.x, frame.y),
  };
}

canvas.addEventListener(
  "pointerdown",
  (e) => {
    if (e.pointerType === "touch") {
      contacts.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (contacts.size < 2 && !cameraGesture) return;

      if (contacts.size === 2) {
        if (activePointer !== null) releaseGrab();

        startTwoFinger();
      }

      for (const id of contacts.keys()) canvas.setPointerCapture(id);
    } else if (
      (e.button === 1 || (e.button === 0 && e.altKey)) &&
      !cameraGesture &&
      activePointer === null &&
      !keyboard
    ) {
      cameraGesture = {
        kind: "mouse",
        id: e.pointerId,
        anchor: zoomAnchor(e.clientX, e.clientY),
      };

      canvas.setPointerCapture(e.pointerId);
    } else return;

    e.stopImmediatePropagation();
    e.preventDefault();
  },
  { capture: true },
);

canvas.addEventListener(
  "pointermove",
  (e) => {
    if (contacts.has(e.pointerId))
      contacts.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (!cameraGesture) return;

    if (cameraGesture.kind === "touch" && contacts.size >= 2) {
      const frame = touchFrame();
      placeZoom(
        (cameraGesture.scale * frame.distance) / cameraGesture.distance,
        cameraGesture.anchor,
        frame.x,
        frame.y,
      );
    } else if (cameraGesture.id === e.pointerId) {
      placeZoom(zoomFactor, cameraGesture.anchor, e.clientX, e.clientY);
    }

    e.stopImmediatePropagation();
    e.preventDefault();
  },
  { capture: true },
);

// Pointer capture can change when a stocking tears; the finger itself is still down.

for (const event of ["pointerup", "pointercancel"])
  window.addEventListener(
    event,
    (e) => {
      const tracked = contacts.delete(e.pointerId);

      if (!cameraGesture || (!tracked && cameraGesture.id !== e.pointerId))
        return;

      if (cameraGesture.kind === "touch" && contacts.size >= 2)
        startTwoFinger();

      if (!contacts.size || cameraGesture.id === e.pointerId)
        cameraGesture = null;

      e.stopImmediatePropagation();
    },
    { capture: true },
  );

window.addEventListener("blur", () => {
  contacts.clear();
  cameraGesture = null;
});

canvas.addEventListener("pointerdown", capturePointer);

/**
 * Converts a drag-plane pointer displacement vector into the local-space
 * stocking pull target, evaluates normalized tension, and triggers tearing
 * when tension reaches the knit failure limit (`1.0`).
 */
function updateGrabTargetFromPointer(pointerDelta) {
  if (!activeStockingGrab?.held) return;

  const pullScale = PHYSICS_CONFIG.pointerPullStrength;
  const scaledLength = pointerDelta.length() * pullScale;
  const tearLimit =
    0.29 + 0.56 * (fabric.elastic / 100) + fabric.denier * 0.0022;

  const outwardPullDepth = 0.016 + Math.min(0.4, scaledLength * 0.57);

  activeStockingGrab.target
    .copy(pointerDelta)
    .multiplyScalar(pullScale)
    .addScaledVector(planeNormal, -outwardPullDepth)
    .applyQuaternion(body.quaternion.clone().invert());

  fabricTension = scaledLength / tearLimit;
  clothSound.drag(activeStockingGrab.target, fabricTension);

  if (fabricTension >= 1) {
    clothSound.tear();
    reflex.side = activeStockingGrab.leg.side;
    reflex.pulse = 0.19;
    tear(
      activeStockingGrab.leg,
      activeStockingGrab.uv,
      pointerDelta,
      activeStockingGrab,
    );
    releaseGrab(true);
  }
}

canvas.addEventListener("pointermove", (e) => {
  if (activePointer !== null && activePointer !== e.pointerId) return;

  if (orbit) {
    goalAngle =
      orbit.angle -
      ((e.clientX - orbit.x) * TAU) / Math.max(340, stage.clientWidth * 0.9);

    goalPitch = clamp(
      orbit.pitch + (e.clientY - orbit.y) * 0.0021,
      -0.13,
      0.17,
    );

    if (reduced) {
      angle = goalAngle;
      pitch = goalPitch;
      positionCamera();
    }

    return;
  }

  updateRay(e);

  if (
    skirtDrapeSimulation.pinch &&
    !dressPinned &&
    activePointer === e.pointerId
  ) {
    const activePinch = skirtDrapeSimulation.pinch;

    if (ray.ray.intersectPlane(dragPlane, onPlane)) {
      const pullScale = PHYSICS_CONFIG.pointerPullStrength;
      const pointerDelta = onPlane
        .sub(activePinch.worldOrigin)
        .multiplyScalar(pullScale);
      const maxSkirtPull = 0.78;
      const pullDistance = pointerDelta.length();

      fabricTension = Math.min(0.99, pullDistance / maxSkirtPull);

      activePinch.delta
        .copy(pointerDelta)
        .clampLength(0, maxSkirtPull)
        .addScaledVector(planeNormal, -Math.min(0.3, pullDistance * 0.48))
        .applyQuaternion(body.quaternion.clone().invert());

      clothSound.drag(activePinch.delta, fabricTension, true);
    }
    return;
  }

  if (
    activeStockingGrab?.held &&
    !activeStockingGrab.pinned &&
    activePointer === e.pointerId
  ) {
    if (ray.ray.intersectPlane(dragPlane, onPlane))
      updateGrabTargetFromPointer(onPlane.sub(activeStockingGrab.worldAnchor));
  }
});

function finishOrbit() {
  if (!orbit) return;

  // Finish at the gesture's last pose, so the next contact ray uses the displayed view.

  angle = goalAngle;
  pitch = goalPitch;
  orbit = null;
  positionCamera();

  canvas.style.cursor = "grab";
}

/**
 * Releases any active pointer grab, skirt pinch, or pinned cloth state,
 * triggering acoustic rebound cues and resetting pointer capture.
 */
function releaseGrab(isBrokenByTear = false) {
  clothSound.stopStroke();

  finishOrbit();
  dressPinned = false;
  skirtDrapeSimulation.releasePinch();

  $("#unpin").hidden = true;

  if (activeStockingGrab?.held) {
    const contactNode = activeStockingGrab.contactNode;

    activeStockingGrab.releaseLift = contactNode
      ? Math.max(
          0,
          contactNode.dx * contactNode.nx +
            contactNode.dy * contactNode.ny +
            contactNode.dz * contactNode.nz,
        )
      : 0;

    activeStockingGrab.pinned = false;
    activeStockingGrab.held = false;
    activeStockingGrab.age = 0;
    activeStockingGrab.target.set(0, 0, 0);
    if (isBrokenByTear) mannequinSway.velocityX += 0.11;
  }

  const pointerId = activePointer;
  activePointer = null;
  keyboard = false;

  if (pointerId !== null && canvas.hasPointerCapture(pointerId))
    canvas.releasePointerCapture(pointerId);

  glove.visible = false;
  canvas.style.cursor = "grab";
  showStatus();
}

for (const type of ["pointerup", "pointercancel", "lostpointercapture"])
  canvas.addEventListener(type, (e) => {
    if (e.pointerId !== activePointer) return;

    if (orbit && (activeStockingGrab?.pinned || dressPinned)) {
      finishOrbit();
      activePointer = null;
      if (canvas.hasPointerCapture(e.pointerId))
        canvas.releasePointerCapture(e.pointerId);
    } else releaseGrab();
  });

window.addEventListener("blur", () => releaseGrab());

// A new tear can only remove yarn. Composite its coverage into the persistent mask

// after drawing the few fibres that survive this particular pull.

const tearStamp = document.createElement("canvas");

tearStamp.width = 1024;
tearStamp.height = 1536;

const stampPen = tearStamp.getContext("2d", { willReadFrequently: true });

// R is surviving yarn, G is the structural opening, and B identifies the gathered

// yarn at a ladder's sides. Undropped cross-threads remain between successive cells.

function drawLadders(pen, rx, ry, rand, verticalPull) {
  const count = clamp(Math.round(rx * 0.36), 12, 22),
    span = rx * (0.76 + 0.12 * rand(40)),
    lean = (rand(61) - 0.5) * 0.19;

  const tensionSide = (rand(43) - 0.5) * 0.86,
    lowerLong = verticalPull < 0.23;

  for (const sign of [-1, 1]) {
    const long = sign > 0 === lowerLong,
      offset = sign > 0 ? tensionSide : -tensionSide;

    const course = clamp(ry * 0.12, 3.2, 6.2);

    function track(x, y) {
      const t = Math.min(1, Math.abs(y) / (ry * 6));

      return (
        x * (1 - 0.24 * t) +
        rx * (((lean * y) / ry) * 0.36 + 0.034 * Math.sin((y / ry) * 2.4) * t)
      );
    }

    for (let lane = 0; lane < count; lane++) {
      const left =
        span * (((lane + 0.2 * Math.sin(2.43 * lane)) * 2) / count - 1);

      const right =
        span *
        (((lane + 1 + 0.2 * Math.sin(2.43 * (lane + 1))) * 2) / count - 1);

      const mid = (left + right) / 2,
        u = mid / span;

      const envelope = Math.exp(-((u - offset) ** 2) / 0.51);

      const root = ry * 0.78 * Math.sqrt(Math.max(0.04, 1 - (mid / rx) ** 2));

      const length =
        ry *
        (0.68 + (long ? 4.75 : 2.85) * envelope) *
        (0.73 +
          0.23 * rand(lane + sign * 20) +
          0.26 * Math.sin(lane * 1.43 + offset) ** 2);

      const skew = (rand(92 + lane) - 0.5) * 3;

      for (let j = 0, d = 0; d < length; j++) {
        const t = d / length,
          step = course * (0.75 + 0.65 * rand(150 + j + lane * 35));

        const y = sign * (root + d),
          end = sign * (root + Math.min(length, d + step));

        const bar = (j % 5 === 1 ? 0.96 : 0.18) + 0.35 * rand(309 + j + lane);

        const inset =
          (right - left) *
          (0.085 + 0.11 * rand(lane + 200) + 0.26 * smooth(0.54, 1, t));

        const x0 = left + inset,
          x1 = right - inset;

        const tone = Math.round(
          26 +
            75 * rand(241 + lane) +
            (143 + 12 * Math.sin(lane * 1.43)) * smooth(0.39, 1, t),
        );

        pen.fillStyle = "rgb(" + tone + ",255,255)";

        pen.beginPath();
        pen.moveTo(track(x0, y), y);
        pen.lineTo(track(x1, y), y + skew);

        pen.lineTo(track(x1, end), end + skew);
        pen.lineTo(track(x0, end), end);
        pen.closePath();
        pen.fill();

        // Highlight a surviving lengthwise thread on the thin side. Its brightness

        // is shaded on the 3D surface by the same moving lamp as the intact nylon.

        pen.strokeStyle = "rgb(239,255," + Math.round(77 + 174 * t) + ")";
        pen.lineWidth = 0.62;

        pen.beginPath();
        pen.moveTo(track(left, y), y);
        pen.lineTo(track(left, end), end);
        pen.stroke();

        d += step + bar;
      }
    }

    // A few unbroken courses bridge several missing loops and sag between the rails.

    pen.save();
    pen.globalCompositeOperation = "source-over";

    for (let k = 0; k < (long ? 11 : 6); k++) {
      const dist = sign * ry * (1.04 + k * 0.15 + 0.09 * rand(604 + k));

      const mid = span * (offset + 0.42 * (rand(630 + k) - 0.5)),
        half = span * (0.12 + 0.21 * rand(652 + k));

      const left = track(mid - half, dist),
        right = track(mid + half, dist);

      pen.strokeStyle = "rgba(183,255,84,.67)";
      pen.lineWidth = 0.75 + 0.65 * rand(672 + k);

      pen.beginPath();
      pen.moveTo(left, dist);
      pen.quadraticCurveTo((left + right) / 2, dist + 2.4, right, dist - 0.9);
      pen.stroke();
    }

    pen.restore();
  }
}

// Stamp one physical opening into every UV island it touches. Projection

// onto the resting knit prevents a tear from ending at the texture seam.

function projectRiseTear(patch, stamp, scaleX, scaleY) {
  const { leg, triangle, bary } = patch;

  const corners = triangle.map((i) =>
    new THREE.Vector3().fromArray(leg.rest, 3 * i),
  );

  const origin = new THREE.Vector3();

  corners.forEach((p, k) => origin.addScaledVector(p, bary.getComponent(k)));

  const normal = THREE.Triangle.getNormal(...corners, new THREE.Vector3());

  const across = new THREE.Vector3(0, 1, 0).cross(normal);

  if (across.lengthSq() < 0.012)
    across.set(1, 0, 0).addScaledVector(normal, -normal.x);

  across.normalize();
  const along = normal.clone().cross(across).normalize();

  const ids = new Set(patch.nodes.map((n) => n.id));

  const w = stamp.width,
    h = stamp.height;

  const hw = Math.min(w / 2, Math.ceil(0.18 * scaleX)),
    hh = Math.min(h / 2, Math.ceil(0.84 * scaleY));

  const ink = stamp
    .getContext("2d")
    .getImageData(w / 2 - hw, h / 2 - hh, 2 * hw, 2 * hh);

  for (const owner of patch.meshLegs) {
    const g = owner.cloth.geometry,
      indices = g.index.array,
      uv = g.attributes.uv,
      vertices = new Map();

    const pixels = owner.pen.getImageData(0, 0, w, h);

    function vertex(i) {
      let v = vertices.get(i);

      if (!v) {
        const p = new THREE.Vector3().fromArray(owner.rest, i * 3).sub(origin);

        v = {
          u: uv.getX(i) * w,
          v: (1 - uv.getY(i)) * h,
          x: hw + p.dot(across) * scaleX,
          y: hh - p.dot(along) * scaleY,
          depth: p.dot(normal),
        };

        vertices.set(i, v);
      }

      return v;
    }

    for (let f = 0; f < indices.length; f += 3) {
      const ia = indices[f],
        ib = indices[f + 1],
        ic = indices[f + 2];

      if (
        !ids.has(owner.riseIds[ia]) ||
        !ids.has(owner.riseIds[ib]) ||
        !ids.has(owner.riseIds[ic])
      )
        continue;

      const a = vertex(ia),
        b = vertex(ib),
        c = vertex(ic);

      if (
        Math.max(a.x, b.x, c.x) < 0 ||
        Math.min(a.x, b.x, c.x) >= ink.width ||
        Math.max(a.y, b.y, c.y) < 0 ||
        Math.min(a.y, b.y, c.y) >= ink.height
      )
        continue;

      if ((b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y) >= 0) continue;

      const bu = b.u - a.u,
        bv = b.v - a.v,
        cu = c.u - a.u,
        cv = c.v - a.v,
        det = bu * cv - bv * cu;

      if (Math.abs(det) < 1e-7) continue;

      const left = Math.max(0, Math.floor(Math.min(a.u, b.u, c.u))),
        right = Math.min(w - 1, Math.ceil(Math.max(a.u, b.u, c.u)));

      const top = Math.max(0, Math.floor(Math.min(a.v, b.v, c.v))),
        bottom = Math.min(h - 1, Math.ceil(Math.max(a.v, b.v, c.v)));

      for (let y = top; y <= bottom; y++)
        for (let x = left; x <= right; x++) {
          const u = x + 0.5 - a.u,
            v = y + 0.5 - a.v,
            s = (u * cv - v * cu) / det,
            t = (bu * v - bv * u) / det;

          if (
            s < 0 ||
            t < 0 ||
            s + t > 1 ||
            Math.abs(
              a.depth + s * (b.depth - a.depth) + t * (c.depth - a.depth),
            ) > 0.22
          )
            continue;

          const sx = Math.floor(a.x + s * (b.x - a.x) + t * (c.x - a.x)),
            sy = Math.floor(a.y + s * (b.y - a.y) + t * (c.y - a.y));

          if (sx < 0 || sy < 0 || sx >= ink.width || sy >= ink.height) continue;

          const from = (sy * ink.width + sx) * 4,
            to = (y * w + x) * 4;

          for (let k = 0; k < 3; k++)
            pixels.data[to + k] = Math.min(
              pixels.data[to + k],
              ink.data[from + k],
            );
        }
    }

    owner.pen.putImageData(pixels, 0, 0);
    owner.texture.needsUpdate = true;
  }
}

function tear(leg, uv, delta, patch) {
  lastTear = (patch?.rise ? legs : [leg]).map((owner) => ({
    owner,
    holes: owner.holes.slice(),
    pixels: owner.pen.getImageData(0, 0, owner.mask.width, owner.mask.height),
  }));

  const mask = tearStamp,
    pen = stampPen;

  pen.fillStyle = "white";
  pen.fillRect(0, 0, mask.width, mask.height);

  const projected = !!patch?.rise;

  const cx = mask.width / 2,
    cy = projected ? mask.height / 2 : (1 - uv.y) * mask.height;

  const seed = uv.x * 198 + uv.y * 353 + leg.holes.length * 42;

  const rand = (n) => {
    const x = Math.sin(n * 78.23 + seed * 41.5) * 43758.5;
    return x - Math.floor(x);
  };

  const scaleX = mask.width / (TAU * sampleProfile(uv.y * torsoHeight, 1));

  const rx =
    (0.064 + 0.016 * (1 - Math.min(1, Math.abs(delta.y)))) *
    (0.79 + 0.35 * rand(390)) *
    clamp(1.08 - fabric.denier * 0.003, 0.8, 1.06) *
    scaleX;

  const ry =
    (((0.109 + Math.min(0.06, Math.abs(delta.y) * 0.12)) *
      (0.84 + 0.3 * rand(493))) /
      torsoHeight) *
    mask.height;

  const onCourse = (u) =>
    legPoint(
      u,
      courseHeight(uv.y * torsoHeight, courseOffset(legAzimuth(u, leg.side))) /
        torsoHeight,
      leg.side,
    );

  const courseAxis = onCourse(uv.x + 0.002)
    .sub(onCourse(uv.x - 0.002))
    .transformDirection(body.matrixWorld);

  pen.save();
  pen.translate(cx, cy);
  pen.rotate(clamp(-delta.dot(courseAxis) * 0.06, -0.075, 0.075));
  pen.globalCompositeOperation = "darken";

  drawLadders(pen, rx, ry, rand, delta.y);

  pen.beginPath();

  for (let k = 0; k <= 110; k++) {
    const a = (k / 110) * TAU,
      ruffle =
        1 +
        0.072 * Math.sin(3 * a + seed) +
        0.036 * Math.cos(5 * a - seed * 0.2) +
        0.022 * Math.cos(9 * a + seed * 0.3) +
        0.014 * Math.sin(19 * a + seed);

    const x = (Math.cos(a) * ruffle + 0.12 * Math.sin(a) * Math.sin(seed)) * rx,
      y = Math.sin(a) * ry * ruffle + x * 0.065;

    if (k === 0) pen.moveTo(x, y);
    else pen.lineTo(x, y);
  }
  pen.closePath();
  pen.fillStyle = "#000";
  pen.fill();

  pen.globalCompositeOperation = "source-over";

  const end = rand(42) > 0.5 ? 1 : -1;

  const bridges = 2 + Math.floor(rand(52) * 4);

  for (let k = 0; k < bridges; k++) {
    const frac =
      (k === bridges - 1 ? -end : end) * (0.45 + 0.48 * rand(k + 425));

    const w = rx * Math.sqrt(1 - frac * frac),
      y = ry * frac,
      slant = (rand(k + 73) - 0.5) * 6;

    pen.strokeStyle = "rgba(177,0,63,.96)";
    pen.lineWidth = 1.15 + 1.05 * rand(k + 63);

    pen.beginPath();
    pen.moveTo(-1.02 * w, y);
    pen.bezierCurveTo(
      -0.43 * w,
      y + slant,
      0.26 * w,
      y + 1.8 + slant,
      w * 1.02,
      y + slant * 0.72,
    );
    pen.stroke();
  }

  pen.restore();

  if (projected) {
    projectRiseTear(patch, mask, scaleX, mask.height / torsoHeight);

    leg.holes.push(uv.clone());
    updateTearRelief(leg);
    return;
  }

  // Two failures on the same wale draw out the stitches between the openings.

  for (const old of leg.holes) {
    const du = uv.x - old.x - Math.round(uv.x - old.x),
      dv = uv.y - old.y;

    if (Math.abs(du) > 0.022 || Math.abs(dv) > 0.15 || Math.abs(dv) < 0.018)
      continue;

    const ox = cx - du * mask.width,
      oy = (1 - old.y) * mask.height;

    pen.save();
    pen.globalCompositeOperation = "darken";

    for (let i = 0; i < 64; i++) {
      const side = ((i / 63) * 2 - 1) * rx * 0.8,
        center = 1 - Math.abs(i / 32 - 1);

      pen.lineWidth = 0.7 + rand(i + 53) * 1.6;

      const tone = Math.round(195 - center * 120 + rand(i + 82) * 37);

      pen.strokeStyle = "rgb(" + tone + ",255,229)";

      pen.beginPath();
      pen.moveTo(ox + side, oy);
      pen.bezierCurveTo(
        ox + side * 0.77,
        oy + (cy - oy) * 0.35,
        cx + side * 0.7,
        oy + (cy - oy) * 0.65,
        cx + side,
        cy,
      );
      pen.stroke();
    }
    pen.restore();
  }

  // Stamp in periodic UV space, including holes and existing runs across the back seam.

  const dx = uv.x * mask.width - cx;

  leg.pen.save();
  leg.pen.globalCompositeOperation = "darken";

  leg.pen.drawImage(mask, dx, 0);

  if (dx !== 0) leg.pen.drawImage(mask, dx - Math.sign(dx) * mask.width, 0);

  leg.pen.restore();

  leg.texture.needsUpdate = true;

  leg.holes.push(uv.clone());
  updateTearRelief(leg);
}

/**
 * ============================================================================
 * STOCKING COLLISION DETECTION & SPRING-DAMPER SOLVER
 * ============================================================================
 * Projects deformed stocking vertices against the cached polar leg colliders
 * and integrates spring-damper + shear-coupling forces for grabbed patches.
 */

/**
 * Projects a single vertex radially outside the posed anatomical leg surface
 * collider at its height `posY`. When checking against the opposite leg (`isPeerLeg`),
 * preserves entry-side normals so stitches never snap through a thin calf.
 */
function resolveLegSurfaceCollision(
  positionBuffer,
  coordOffset,
  leg,
  prevX,
  prevZ,
  isPeerLeg,
) {
  const posX = positionBuffer[coordOffset];
  const posY = positionBuffer[coordOffset + 1];
  const posZ = positionBuffer[coordOffset + 2];

  const legHeightShift = stanceHeight(posY, leg.side);
  const colliderRowFloat = clamp(
    ((posY - legHeightShift) / torsoHeight) * 256,
    0,
    255.99999,
  );

  const lowerRowIdx = Math.floor(colliderRowFloat);
  const rowBlend = colliderRowFloat - lowerRowIdx;
  const lowerSlice = leg.colliders[lowerRowIdx];
  const upperSlice = leg.colliders[lowerRowIdx + 1];

  const centerX = lowerSlice.cx + (upperSlice.cx - lowerSlice.cx) * rowBlend;
  const centerZ = lowerSlice.cz + (upperSlice.cz - lowerSlice.cz) * rowBlend;

  if (!isPeerLeg && customBodyColliderMeshes.length) {
    return resolveCustomBodyCollision(
      positionBuffer,
      coordOffset,
      centerX,
      centerZ,
      0.005,
    );
  }

  let offsetX = posX - centerX;
  let offsetZ = posZ - centerZ;
  let radialDist = Math.hypot(offsetX, offsetZ);

  if (radialDist > Math.max(lowerSlice.bound, upperSlice.bound)) return false;

  function sampleColliderRadius(dx, dz) {
    const angleIndex = (Math.atan2(dx, dz) / TAU + 0.5) * 128;
    const binIdx = Math.min(127, Math.floor(angleIndex));
    const binBlend = angleIndex - binIdx;

    const rLower =
      lowerSlice.radial[binIdx] +
      (lowerSlice.radial[binIdx + 1] - lowerSlice.radial[binIdx]) * binBlend;
    const rUpper =
      upperSlice.radial[binIdx] +
      (upperSlice.radial[binIdx + 1] - upperSlice.radial[binIdx]) * binBlend;

    return rLower + (rUpper - rLower) * rowBlend + (isPeerLeg ? 0.01 : 0.005);
  }

  let surfaceRadius = sampleColliderRadius(offsetX, offsetZ);

  if (radialDist >= surfaceRadius) return false;

  if (
    isPeerLeg &&
    (radialDist < 0.0001 ||
      (prevX - centerX) * offsetX + (prevZ - centerZ) * offsetZ <= 0)
  ) {
    offsetX = prevX - centerX;
    offsetZ = prevZ - centerZ;
    radialDist = Math.hypot(offsetX, offsetZ);
    surfaceRadius = sampleColliderRadius(offsetX, offsetZ);
  }

  if (radialDist < 1e-7) {
    offsetX = -leg.side;
    offsetZ = 0;
    radialDist = 1;
  }

  positionBuffer[coordOffset] =
    centerX + (offsetX * surfaceRadius) / radialDist;
  positionBuffer[coordOffset + 2] =
    centerZ + (offsetZ * surfaceRadius) / radialDist;

  return true;
}

const edgeMidpointSample = new Float64Array(3);

/**
 * Resolves interior edge and triangle penetrations against the opposite leg
 * collider so stretched stocking chords cannot cut through the knee or calf.
 */
function resolvePatchTriangleCollisions(patch, peerLeg, positionBuffer) {
  const contactFaces = patch.contactFaces;

  function separateEdgeOrTriangle(offsetA, offsetB, offsetC) {
    const isEdgeOnly = offsetC < 0;
    const sampleDivisor = isEdgeOnly ? 2 : 3;

    const midX =
      (positionBuffer[offsetA] +
        positionBuffer[offsetB] +
        (isEdgeOnly ? 0 : positionBuffer[offsetC])) /
      sampleDivisor;
    const midY =
      (positionBuffer[offsetA + 1] +
        positionBuffer[offsetB + 1] +
        (isEdgeOnly ? 0 : positionBuffer[offsetC + 1])) /
      sampleDivisor;
    const midZ =
      (positionBuffer[offsetA + 2] +
        positionBuffer[offsetB + 2] +
        (isEdgeOnly ? 0 : positionBuffer[offsetC + 2])) /
      sampleDivisor;

    edgeMidpointSample[0] = midX;
    edgeMidpointSample[1] = midY;
    edgeMidpointSample[2] = midZ;

    if (
      !resolveLegSurfaceCollision(
        edgeMidpointSample,
        0,
        peerLeg,
        midX,
        midZ,
        true,
      )
    ) {
      return false;
    }

    const pushX = edgeMidpointSample[0] - midX;
    const pushZ = edgeMidpointSample[2] - midZ;

    positionBuffer[offsetA] += pushX;
    positionBuffer[offsetA + 2] += pushZ;
    positionBuffer[offsetB] += pushX;
    positionBuffer[offsetB + 2] += pushZ;

    if (!isEdgeOnly) {
      positionBuffer[offsetC] += pushX;
      positionBuffer[offsetC + 2] += pushZ;
    }

    return true;
  }

  for (let pass = 0; pass < 3; pass++) {
    let anySeparated = false;

    for (let q = 0; q < contactFaces.length; q += 4) {
      const offsetA = contactFaces[q];
      const offsetB = contactFaces[q + 1];
      const offsetC = contactFaces[q + 2];
      const offsetD = contactFaces[q + 3];

      const posY = positionBuffer[offsetA + 1];
      if (posY > 3.23) continue;

      const colliderRow =
        peerLeg.colliders[
          clamp(Math.round((posY / torsoHeight) * 256), 0, 256)
        ];
      const searchMargin = colliderRow.bound + 0.13;

      if (
        Math.abs(positionBuffer[offsetA] - colliderRow.cx) > searchMargin ||
        Math.abs(positionBuffer[offsetA + 2] - colliderRow.cz) > searchMargin
      ) {
        continue;
      }

      if (separateEdgeOrTriangle(offsetA, offsetB, -1)) anySeparated = true;
      if (separateEdgeOrTriangle(offsetA, offsetC, -1)) anySeparated = true;
      if (separateEdgeOrTriangle(offsetA, offsetD, -1)) anySeparated = true;
      if (separateEdgeOrTriangle(offsetA, offsetB, offsetD))
        anySeparated = true;
      if (separateEdgeOrTriangle(offsetA, offsetC, offsetD))
        anySeparated = true;
    }

    if (!anySeparated) break;

    for (const node of patch.nodes) {
      const coordOffset = node.index * 3;

      resolveLegSurfaceCollision(
        positionBuffer,
        coordOffset,
        patch.leg,
        positionBuffer[coordOffset],
        positionBuffer[coordOffset + 2],
        false,
      );

      if (positionBuffer[coordOffset + 1] < 3.23) {
        resolveLegSurfaceCollision(
          positionBuffer,
          coordOffset,
          peerLeg,
          positionBuffer[coordOffset],
          positionBuffer[coordOffset + 2],
          true,
        );
      }
    }
  }
}

/**
 * Advances mannequin body sway, tension relaxation, and the spring-damper
 * simulation of the grabbed stocking vertex patch by `deltaTime`.
 */
function updateStockingPhysics(deltaTime) {
  const isHeld = activeStockingGrab?.held;

  if (!isHeld && !skirtDrapeSimulation.pinch) {
    fabricTension *= Math.exp(-deltaTime * 9);
  }

  const elasticFactor = fabric.elastic / 100;
  const activeForcingVector = isHeld
    ? activeStockingGrab.target
    : skirtDrapeSimulation.pinch?.delta;

  const targetSwayX = activeForcingVector ? activeForcingVector.x * 0.065 : 0;
  const targetSwayY = activeForcingVector ? activeForcingVector.y * 0.05 : 0;

  mannequinSway.velocityX +=
    ((targetSwayX - mannequinSway.x) * 62 - 6 * mannequinSway.velocityX) *
    deltaTime;
  mannequinSway.velocityY +=
    ((targetSwayY - mannequinSway.y) * 62 - 6 * mannequinSway.velocityY) *
    deltaTime;

  mannequinSway.x += mannequinSway.velocityX * deltaTime;
  mannequinSway.y += mannequinSway.velocityY * deltaTime;

  if (!activeStockingGrab) return;

  const { nodes, target, leg, anchorIndex, anchorRest } = activeStockingGrab;

  const targetPullX = isHeld
    ? target.x - (leg.rest[anchorIndex] - anchorRest.x)
    : 0;
  const targetPullZ = isHeld
    ? target.z - (leg.rest[anchorIndex + 2] - anchorRest.z)
    : 0;

  const springStiffness = isHeld
    ? PHYSICS_CONFIG.stockingSpringHeld
    : PHYSICS_CONFIG.stockingSpringRelease + 100 * elasticFactor;
  const neighborCoupling =
    (isHeld
      ? PHYSICS_CONFIG.stockingNeighborCouplingHeld
      : PHYSICS_CONFIG.stockingNeighborCouplingRelease) *
    PHYSICS_CONFIG.structuralStiffness;

  const releaseDampingScale = PHYSICS_CONFIG.damping / 3.85;
  const dampingRate = isHeld
    ? PHYSICS_CONFIG.stockingDampingHeld
    : (activeStockingGrab.rise
        ? 2 * Math.sqrt(springStiffness)
        : 11.5 + 3 * (1 - elasticFactor)) * releaseDampingScale;

  const velocityDrag = Math.exp(-dampingRate * deltaTime);

  // --- Step 1: Integrate Spring-Damper + Neighbor Coupling Forces ---
  for (const node of nodes) {
    let neighborPullX = 0;
    let neighborPullY = 0;
    let neighborPullZ = 0;

    for (const neighborNodeIdx of node.neighbors) {
      const neighbor = nodes[neighborNodeIdx];
      neighborPullX += neighbor.dx - node.dx;
      neighborPullY += neighbor.dy - node.dy;
      neighborPullZ += neighbor.dz - node.dz;
    }

    let pullForceX = targetPullX;
    let pullForceY = target.y;
    let pullForceZ = targetPullZ;

    if (activeStockingGrab.rise) {
      // The continuous hip panel is supported by both thighs and the briefs.
      // Friction limits sliding until the local sheet is lifted off its support.
      const normalLoad =
        pullForceX * node.nx + pullForceY * node.ny + pullForceZ * node.nz;
      const liftMagnitude = Math.max(0, normalLoad);
      const slideFactor = 0.08 + 0.6 * smooth(0.09, 0.44, liftMagnitude);

      const tangentShear = Math.hypot(
        pullForceX - normalLoad * node.nx,
        pullForceY - normalLoad * node.ny,
        pullForceZ - normalLoad * node.nz,
      );

      const outwardPush =
        (1 - slideFactor) * liftMagnitude + 0.25 * tangentShear;

      pullForceX = slideFactor * pullForceX + outwardPush * node.nx;
      pullForceY = slideFactor * pullForceY + outwardPush * node.ny;
      pullForceZ = slideFactor * pullForceZ + outwardPush * node.nz;
    }

    node.vx =
      (node.vx +
        ((pullForceX * node.weight - node.dx) * springStiffness +
          neighborPullX * neighborCoupling) *
          deltaTime) *
      velocityDrag;

    node.vy =
      (node.vy +
        ((pullForceY * node.weight - node.dy) * springStiffness +
          neighborPullY * neighborCoupling) *
          deltaTime) *
      velocityDrag;

    node.vz =
      (node.vz +
        ((pullForceZ * node.weight - node.dz) * springStiffness +
          neighborPullZ * neighborCoupling) *
          deltaTime) *
      velocityDrag;
  }

  // --- Step 2: Advance Positions & Project Against Leg Skin Colliders ---
  const primaryPositions = leg.cloth.geometry.attributes.position.array;
  const peerLeg = legs[leg.side < 0 ? 1 : 0];

  for (const node of nodes) {
    node.dx += node.vx * deltaTime;
    node.dy += node.vy * deltaTime;
    node.dz += node.vz * deltaTime;

    const ownerLeg = node.leg || leg;
    const positionArray = ownerLeg.cloth.geometry.attributes.position.array;
    const coordOffset = node.index * 3;

    // A stitch can slide or lift from its contact patch. Keep it on the
    // original side even when the requested pinch lies beyond a narrow calf.
    const inwardPenetration = Math.min(
      0,
      node.dx * node.nx + node.dy * node.ny + node.dz * node.nz,
    );

    node.dx -= inwardPenetration * node.nx;
    node.dy -= inwardPenetration * node.ny;
    node.dz -= inwardPenetration * node.nz;

    const newX = ownerLeg.rest[coordOffset] + node.dx;
    const newY = ownerLeg.rest[coordOffset + 1] + node.dy;
    const newZ = ownerLeg.rest[coordOffset + 2] + node.dz;

    const prevX = positionArray[coordOffset];
    const prevZ = positionArray[coordOffset + 2];

    node.previousX = prevX;
    node.previousZ = prevZ;

    positionArray[coordOffset] = newX;
    positionArray[coordOffset + 1] = newY;
    positionArray[coordOffset + 2] = newZ;

    if (!activeStockingGrab.rise || ownerLeg.rest[coordOffset + 1] <= 3.0) {
      resolveLegSurfaceCollision(
        positionArray,
        coordOffset,
        ownerLeg,
        prevX,
        prevZ,
        false,
      );

      if (newY < 3.23) {
        resolveLegSurfaceCollision(
          positionArray,
          coordOffset,
          ownerLeg === leg ? peerLeg : leg,
          prevX,
          prevZ,
          true,
        );
      }
    }
  }

  if (!activeStockingGrab.rise) {
    resolvePatchTriangleCollisions(
      activeStockingGrab,
      peerLeg,
      primaryPositions,
    );
  }

  // --- Step 3: Post-Collision Velocity Sync, Seam Stitching & Hull Deposit ---
  for (const node of nodes) {
    const ownerLeg = node.leg || leg;
    const positionArray = ownerLeg.cloth.geometry.attributes.position.array;
    const coordOffset = node.index * 3;

    if (
      Math.abs(
        ownerLeg.rest[coordOffset] + node.dx - positionArray[coordOffset],
      ) +
        Math.abs(
          ownerLeg.rest[coordOffset + 2] +
            node.dz -
            positionArray[coordOffset + 2],
        ) >
      0.00001
    ) {
      node.dx = positionArray[coordOffset] - ownerLeg.rest[coordOffset];
      node.dz = positionArray[coordOffset + 2] - ownerLeg.rest[coordOffset + 2];

      node.vx = clamp(
        (positionArray[coordOffset] - node.previousX) / deltaTime,
        -4,
        4,
      );
      node.vz = clamp(
        (positionArray[coordOffset + 2] - node.previousZ) / deltaTime,
        -4,
        4,
      );
    }

    if (activeStockingGrab.rise) {
      for (let copyIdx = 1; copyIdx < node.copies.length; copyIdx++) {
        const copy = node.copies[copyIdx];
        const copyPositions = copy.leg.cloth.geometry.attributes.position.array;
        const copyOffset = copy.index * 3;

        copyPositions[copyOffset] = positionArray[coordOffset];
        copyPositions[copyOffset + 1] = positionArray[coordOffset + 1];
        copyPositions[copyOffset + 2] = positionArray[coordOffset + 2];
      }
    } else if (node.index % (leg.U + 1) === 0) {
      const seamOffset = coordOffset + 3 * leg.U;
      positionArray[seamOffset] = positionArray[coordOffset];
      positionArray[seamOffset + 1] = positionArray[coordOffset + 1];
      positionArray[seamOffset + 2] = positionArray[coordOffset + 2];
    }

    if (positionArray[coordOffset + 1] > 2.54) {
      dressHull.deposit(
        positionArray[coordOffset],
        positionArray[coordOffset + 1],
        positionArray[coordOffset + 2],
      );
    }
  }

  for (const meshLeg of activeStockingGrab.meshLegs) {
    meshLeg.cloth.geometry.attributes.position.needsUpdate = true;
  }

  if (!isHeld) {
    const contactNode = activeStockingGrab.contactNode;

    if (contactNode && activeStockingGrab.releaseLift > 0.014) {
      const contactGap =
        contactNode.dx * contactNode.nx +
        contactNode.dy * contactNode.ny +
        contactNode.dz * contactNode.nz;

      if (contactGap < Math.max(0.009, activeStockingGrab.releaseLift * 0.1)) {
        clothSound.contact(
          Math.min(1, activeStockingGrab.releaseLift * 2.2),
          Math.max(
            0,
            -(
              contactNode.vx * contactNode.nx +
              contactNode.vy * contactNode.ny +
              contactNode.vz * contactNode.nz
            ),
          ),
        );

        activeStockingGrab.releaseLift = 0;
      }
    }

    activeStockingGrab.age += deltaTime;
    if (activeStockingGrab.age > 0.98) resetStockingPatch();
  }
}

// Cache the anatomical radius, including the kneecap and tibial crest, at each polar angle.

for (const leg of legs)
  leg.colliders = Array.from({ length: 257 }, (_, i) => {
    const v = i / 256,
      c = legCenter(v * torsoHeight, leg.side),
      radius = [],
      angles = [];

    // Rows are indexed in rest-pose leg height. Measure the skin at the

    // corresponding physical height, including this leg's standing offset.

    const skinY = v * torsoHeight + stanceHeight(v * torsoHeight, leg.side);

    // The top of each thigh becomes a D-shaped half pelvis. Its UV seam can move

    // relative to the polar collision grid, so unwrap the measured sample angles.

    for (let k = 0; k <= 128; k++) {
      const p = legSectionPoint(k / 128, skinY, leg.side),
        dx = p.x - c.x,
        dz = p.z - c.z;

      let angle = Math.atan2(dx, dz) / TAU + 0.5;

      if (k) while (angle < angles[k - 1] - 1e-7) angle += 1;

      angles.push(angle);
      radius.push(Math.hypot(dx, dz));
    }

    const radial = new Float32Array(129),
      u = new Float32Array(129);

    for (let j = 0; j <= 128; j++) {
      let target = j / 128;
      target += Math.ceil(angles[0] - target - 1e-8);

      let k = 0;
      while (k < 127 && angles[k + 1] < target) k++;

      const t = clamp(
        (target - angles[k]) / Math.max(1e-7, angles[k + 1] - angles[k]),
        0,
        1,
      );

      radial[j] = radius[k] + (radius[k + 1] - radius[k]) * t;
      u[j] = (k + t) / 128;
    }

    return {
      cx: c.x,
      cz: c.z,
      radial,
      u,
      bound: Math.max(...radial) + 0.032,
      base: radial.slice(),
    };
  });

// The ankle and pelvis stay planted. Opposing upper- and lower-leg weights carry

// the knee inward and slightly forward while the local leg cross-section keeps its volume.

function poseTravel(y, leg) {
  const w = Math.pow(smooth(0.38, 1.61, y), 1.18) * (1 - smooth(1.66, 3.0, y));

  const available = Math.max(
    0,
    Math.abs(legCenter(y, leg.side).x) - sampleProfile(y, 1) - 0.023,
  );

  return [Math.min(w * 0.162, available) * -leg.side, w * 0.055];
}

for (const leg of legs) {
  leg.calmRest = leg.rest.slice();

  leg.calmSkin = leg.baseSkin.slice();

  leg.poseRows = Array.from({ length: leg.V + 1 }, (_, j) =>
    poseTravel((j * torsoHeight) / leg.V, leg),
  );

  leg.poseAmount = 0;

  for (let j = 0; j < leg.colliders.length; j++) {
    const row = leg.colliders[j];
    row.bindX = row.cx;
    row.bindZ = row.cz;

    [row.travelX, row.travelZ] = poseTravel(
      (j * torsoHeight) / (leg.colliders.length - 1),
      leg,
    );
  }
}

const reflex = {
  value: 0,
  velocity: 0,
  onset: 0,
  pulse: 0,
  excitation: 0,
  lastLoad: 0,
  side: 1,
  following: 0,
  balance: 0,
};

function setLegPose(leg, value) {
  if (Math.abs(leg.poseAmount - value) < 1e-6) return;

  const cloth = leg.cloth.geometry;
  const skin = leg.skin.geometry;
  const visiblePositions = cloth.attributes.position.array;

  const skinPositions = skin.attributes.position.array;
  const isLivePatch = activeStockingGrab?.meshLegs.includes(leg);

  for (let rowIdx = 0; rowIdx <= leg.V; rowIdx++) {
    const poseOffset = leg.poseRows[rowIdx];
    const dx = poseOffset[0] * value;
    const dz = poseOffset[1] * value;

    for (
      let coordOffset = rowIdx * (leg.U + 1) * 3,
        rowEnd = coordOffset + (leg.U + 1) * 3;
      coordOffset < rowEnd;
      coordOffset += 3
    ) {
      const restX = leg.calmRest[coordOffset] + dx;
      const restZ = leg.calmRest[coordOffset + 2] + dz;

      if (isLivePatch) {
        visiblePositions[coordOffset] =
          restX + (visiblePositions[coordOffset] - leg.rest[coordOffset]);
        visiblePositions[coordOffset + 2] =
          restZ +
          (visiblePositions[coordOffset + 2] - leg.rest[coordOffset + 2]);
      } else {
        visiblePositions[coordOffset] = restX;
        visiblePositions[coordOffset + 2] = restZ;
      }

      leg.rest[coordOffset] = restX;
      leg.rest[coordOffset + 2] = restZ;
      skinPositions[coordOffset] = leg.calmSkin[coordOffset] + dx;
      skinPositions[coordOffset + 2] = leg.calmSkin[coordOffset + 2] + dz;
    }
  }

  for (const row of leg.colliders) {
    row.cx = row.bindX + row.travelX * value;
    row.cz = row.bindZ + row.travelZ * value;
  }

  leg.poseAmount = value;

  for (const geom of [cloth, skin]) {
    geom.attributes.position.needsUpdate = true;

    geom.computeVertexNormals();
    closeNormalSeam(geom, leg.U, leg.V);
    geom.computeBoundingSphere();
  }

  return true;
}

/**
 * Simulates the involuntary leg muscle recoil/reflex response under high
 * stocking pull tension using an analytic critically damped oscillator.
 */
function updateLegReflexPose(deltaTime) {
  const isLoaded = !!activeStockingGrab?.held && fabricTension > 0.065;

  const elapsedBefore = reflex.onset;

  reflex.onset = isLoaded ? reflex.onset + deltaTime : 0;

  const loadRate = isLoaded
    ? Math.max(0, (fabricTension - reflex.lastLoad) / deltaTime)
    : 0;

  reflex.lastLoad = isLoaded ? fabricTension : 0;

  reflex.excitation = Math.max(
    reflex.excitation * Math.exp(-deltaTime / 0.68),
    smooth(0.25, 1.6, loadRate),
  );

  if (reflex.onset > 0.055 && elapsedBefore <= 0.055) reflex.excitation = 1;

  if (isLoaded) reflex.side = activeStockingGrab.leg.side;

  reflex.pulse = Math.max(0, reflex.pulse - deltaTime);

  const loadFactor =
    isLoaded && reflex.onset > 0.055 ? smooth(0.065, 0.66, fabricTension) : 0;

  const targetReflex = Math.max(
    loadFactor * (0.49 + 0.51 * reflex.excitation),
    reflex.pulse > 0 ? 0.98 : 0,
  );

  const naturalFreq = targetReflex > reflex.value ? 18 : 8.7;

  const displacementError = reflex.value - targetReflex;
  const critTerm = reflex.velocity + naturalFreq * displacementError;
  const decay = Math.exp(-naturalFreq * deltaTime);

  reflex.value = clamp(
    targetReflex + (displacementError + critTerm * deltaTime) * decay,
    0,
    1,
  );

  reflex.velocity =
    (reflex.velocity - naturalFreq * critTerm * deltaTime) * decay;

  if (
    !targetReflex &&
    reflex.value < 0.0003 &&
    Math.abs(reflex.velocity) < 0.005
  ) {
    reflex.value = 0;
    reflex.velocity = 0;
  }

  reflex.following +=
    (reflex.value * 0.88 - reflex.following) * (1 - Math.exp(-deltaTime * 8.2));

  reflex.balance +=
    (reflex.side * reflex.following - reflex.balance) *
    (1 - Math.exp(-deltaTime * 6.5));

  if (!reflex.value && reflex.following < 0.0006) {
    reflex.following = 0;
    reflex.balance = 0;
  }

  let anyLegChanged = false;

  for (const leg of legs) {
    if (
      setLegPose(
        leg,
        leg.side === reflex.side ? reflex.value : reflex.following,
      )
    ) {
      anyLegChanged = true;
    }
  }

  if (anyLegChanged) joinKnitNormals(joinedStitches);
}

function resetLegReflexPose() {
  reflex.balance =
    reflex.following =
    reflex.value =
    reflex.velocity =
    reflex.onset =
    reflex.pulse =
    reflex.excitation =
    reflex.lastLoad =
      0;

  for (const leg of legs) setLegPose(leg, 0);

  joinKnitNormals(joinedStitches);
}

// Only fabric that is still registered against the skin can leave a local pressure
// impression. Remove the old relief smoothly as that piece of fabric slides or lifts.
function updateContactSkinRelief(patch) {
  const { leg, nodes } = patch;
  const skinGeom = leg.skin.geometry;
  const skinPositions = skinGeom.attributes.position.array;

  if (!leg.holes.length || patch.rise) return;

  const clothPositions = leg.cloth.geometry.attributes.position.array;

  let anyVertexChanged = false;

  for (const node of nodes) {
    const coordOffset = node.index * 3;
    const poseOffset = leg.poseRows[node.row];
    const dx = poseOffset[0] * leg.poseAmount;
    const dz = poseOffset[1] * leg.poseAmount;

    const separation = Math.hypot(
      clothPositions[coordOffset] - leg.rest[coordOffset],
      clothPositions[coordOffset + 1] - leg.rest[coordOffset + 1],
      clothPositions[coordOffset + 2] - leg.rest[coordOffset + 2],
    );

    const attachedBlend = 1 - smooth(0.006, 0.045, separation);

    const newX =
      leg.baseSkin[coordOffset] +
      dx +
      (leg.calmSkin[coordOffset] - leg.baseSkin[coordOffset]) * attachedBlend;

    const newZ =
      leg.baseSkin[coordOffset + 2] +
      dz +
      (leg.calmSkin[coordOffset + 2] - leg.baseSkin[coordOffset + 2]) *
        attachedBlend;

    if (
      Math.abs(newX - skinPositions[coordOffset]) +
        Math.abs(newZ - skinPositions[coordOffset + 2]) >
      0.000001
    ) {
      skinPositions[coordOffset] = newX;
      skinPositions[coordOffset + 2] = newZ;
      anyVertexChanged = true;
    }

    if (node.index % (leg.U + 1) === 0) {
      skinPositions[coordOffset + leg.U * 3] = newX;
      skinPositions[coordOffset + leg.U * 3 + 2] = newZ;
    }
  }

  if (anyVertexChanged) {
    skinGeom.attributes.position.needsUpdate = true;
    skinGeom.computeVertexNormals();
    closeNormalSeam(skinGeom, leg.U, leg.V);
  }
}

/**
 * Updates per-vertex knit strain (`stretch` buffer attribute) driven by local
 * triangle area/axial elongation so the shader reveals mesh opening under load.
 */
function updateClothMeshStrain(patch) {
  const { leg, nodes, anchorIndex } = patch;
  const clothGeometry = leg.cloth.geometry;

  const activePositions = clothGeometry.attributes.position.array;
  const restPositions = leg.rest;
  const stretchAttribute = clothGeometry.attributes.stretch;

  const anchorDisplacement = Math.hypot(
    activePositions[anchorIndex] - restPositions[anchorIndex],
    activePositions[anchorIndex + 1] - restPositions[anchorIndex + 1],
    activePositions[anchorIndex + 2] - restPositions[anchorIndex + 2],
  );

  if (patch.rise) {
    for (const node of nodes) {
      const coordOffset = 3 * node.index;
      const nodeRest = node.leg.rest;

      let maxExtension = 0;

      for (const neighborNodeIdx of node.neighbors) {
        const neighbor = nodes[neighborNodeIdx];
        const neighborOffset = 3 * neighbor.index;
        const neighborRest = neighbor.leg.rest;

        const dx = nodeRest[coordOffset] - neighborRest[neighborOffset];
        const dy = nodeRest[coordOffset + 1] - neighborRest[neighborOffset + 1];
        const dz = nodeRest[coordOffset + 2] - neighborRest[neighborOffset + 2];
        const restLength = Math.hypot(dx, dy, dz);

        if (restLength > 0.002) {
          maxExtension = Math.max(
            maxExtension,
            Math.hypot(
              dx + node.dx - neighbor.dx,
              dy + node.dy - neighbor.dy,
              dz + node.dz - neighbor.dz,
            ) /
              restLength -
              1,
          );
        }
      }

      for (const copy of node.copies) {
        copy.leg.cloth.geometry.attributes.stretch.array[copy.index] =
          maxExtension + 0.95 * anchorDisplacement * node.loadWeight;
      }
    }

    for (const owner of patch.meshLegs) {
      owner.cloth.geometry.attributes.stretch.needsUpdate = true;
    }

    return;
  }

  // Compare the two tangent frames about the vertex, in the current reflex pose.
  // Area measures loop opening and the longer axis also catches a sheared, narrow strip.
  const acrossVec = new THREE.Vector3();
  const upVec = new THREE.Vector3();
  const areaNormal = new THREE.Vector3();

  function measureTangentArea(coords, leftIdx, rightIdx, belowIdx, aboveIdx) {
    acrossVec.set(
      coords[rightIdx] - coords[leftIdx],
      coords[rightIdx + 1] - coords[leftIdx + 1],
      coords[rightIdx + 2] - coords[leftIdx + 2],
    );

    upVec.set(
      coords[aboveIdx] - coords[belowIdx],
      coords[aboveIdx + 1] - coords[belowIdx + 1],
      coords[aboveIdx + 2] - coords[belowIdx + 2],
    );

    return areaNormal.crossVectors(acrossVec, upVec).length();
  }

  const rowStride = leg.U + 1;

  for (const node of nodes) {
    const rowStart = node.row * rowStride;
    const colIdx = node.index - rowStart;

    const leftOffset = 3 * (rowStart + ((colIdx + leg.U - 1) % leg.U));
    const rightOffset = 3 * (rowStart + ((colIdx + 1) % leg.U));

    const belowOffset = 3 * (node.index - rowStride);
    const aboveOffset = 3 * (node.index + rowStride);

    const restArea = measureTangentArea(
      restPositions,
      leftOffset,
      rightOffset,
      belowOffset,
      aboveOffset,
    );
    const restU = acrossVec.length();
    const restV = upVec.length();

    const areaRatio =
      measureTangentArea(
        activePositions,
        leftOffset,
        rightOffset,
        belowOffset,
        aboveOffset,
      ) / Math.max(0.000001, restArea);

    const axialStretch = Math.max(
      acrossVec.length() / Math.max(0.0001, restU),
      upVec.length() / Math.max(0.0001, restV),
    );

    const strainAmount =
      0.74 * Math.max(0, areaRatio - 1) +
      0.42 * Math.max(0, axialStretch - 1) +
      0.95 * anchorDisplacement * node.loadWeight * smooth(0.5, 1, areaRatio);

    stretchAttribute.array[node.index] = strainAmount;

    if (colIdx === 0) stretchAttribute.array[node.index + leg.U] = strainAmount;
  }

  stretchAttribute.needsUpdate = true;
}

let lastTear = null;

function undoTear() {
  if (!lastTear) return;

  releaseGrab();
  resetStockingPatch();

  for (const { owner, holes, pixels } of lastTear) {
    owner.pen.putImageData(pixels, 0, 0);
    owner.holes = holes;
    owner.texture.needsUpdate = true;
    updateTearRelief(owner);
  }

  lastTear = null;
  showStatus();
}

onTap($("#undoTear"), undoTear);

window.addEventListener("keydown", (e) => {
  if (
    (e.ctrlKey || e.metaKey) &&
    !e.shiftKey &&
    e.code === "KeyZ" &&
    lastTear &&
    !$("#guide").open &&
    !e.target.matches("input,textarea,[contenteditable=true]")
  ) {
    e.preventDefault();
    undoTear();
  }
});

function repair() {
  lastTear = null;

  releaseGrab();
  resetStockingPatch();
  resetLegReflexPose();
  dressHull.clear();
  skirtDrapeSimulation.reset();
  fabricTension = 0;
  mannequinSway.velocityX = 0;
  mannequinSway.velocityY = 0;
  mannequinSway.x = 0;
  mannequinSway.y = 0;

  for (const l of legs) {
    l.pen.fillStyle = "white";
    l.pen.fillRect(0, 0, l.mask.width, l.mask.height);
    l.texture.needsUpdate = true;
    l.holes = [];
    updateTearRelief(l);
  }

  showStatus();
  toast("织物已复原");
}

onTap($("#repair"), repair);

document.querySelectorAll("[data-view]").forEach((b) =>
  onTap(b, () => {
    if ($("#guide").open) $("#guide").close();

    releaseGrab();
    view = +b.dataset.view;

    const yaw = (view * Math.PI) / 2;

    goalAngle =
      angle + Math.atan2(Math.sin(yaw - angle), Math.cos(yaw - angle));
    goalPitch = 0.01;

    syncViewButtons();

    if (reduced) {
      angle = goalAngle;
      pitch = goalPitch;
      positionCamera();
    }
  }),
);

const keys = new Set(),
  keyDelta = new THREE.Vector3();

canvas.addEventListener("keydown", (e) => {
  canvas.classList.remove("pointer-focus");

  if (
    !e.ctrlKey &&
    !e.metaKey &&
    activePointer === null &&
    !keyboard &&
    !cameraGesture
  ) {
    if (e.key === "+" || e.key === "=" || e.key === "-" || e.key === "0") {
      e.preventDefault();
      zoomAt(
        e.key === "0" ? 1 : zoomFactor * (e.key === "-" ? 1 / 1.15 : 1.15),
      );
      return;
    }
  }

  if (e.code === "Space") {
    e.preventDefault();
    if (
      e.repeat ||
      activeStockingGrab?.held ||
      skirtDrapeSimulation.pinch ||
      activePointer !== null
    )
      return;

    // Pick a visible leg in screen space, including in rear and side views.

    let hit = null;

    for (const y of [-0.03, -0.21, -0.33]) {
      for (const x of [0.18, -0.18, 0, 0.3, -0.3]) {
        ray.setFromCamera(new THREE.Vector2(x, y), camera);

        const candidate = hitCloth();
        if (candidate?.object?.userData.leg) {
          hit = candidate;
          break;
        }
      }
      if (hit) break;
    }

    if (!hit) {
      toast("请先修复织物或切换视角");
      return;
    }

    beginStockingGrab(hit.object.userData.leg, hit.uv, hit.point, hit.face);
    keyboard = true;
    keyDelta.set(0, 0, 0);
  } else if (e.code.startsWith("Arrow") && keyboard) {
    e.preventDefault();
    keys.add(e.code);
  } else if (
    e.code.startsWith("Arrow") &&
    !activeStockingGrab?.held &&
    !skirtDrapeSimulation.pinch
  ) {
    e.preventDefault();
    view = -1;
    syncViewButtons();

    if (e.code === "ArrowLeft") goalAngle -= Math.PI / 18;

    if (e.code === "ArrowRight") goalAngle += Math.PI / 18;

    if (e.code === "ArrowUp") goalPitch = clamp(goalPitch + 0.04, -0.13, 0.17);

    if (e.code === "ArrowDown")
      goalPitch = clamp(goalPitch - 0.04, -0.13, 0.17);
  }
});

window.addEventListener("keyup", (e) => {
  keys.delete(e.code);
  if (e.code === "Space" && keyboard && !activeStockingGrab?.pinned)
    releaseGrab();
});

window.addEventListener("blur", () => keys.clear());

const exploreNav = $("#exploreNav"),
  exploreToggle = $("#exploreToggle"),
  exploreActions = $("#exploreActions");

const musicToggle = $("#musicToggle"),
  musicPlayer = $("#musicPlayer");

musicPlayer.volume = 0.085;

const musicUnlock = new AbortController();

function playMusic() {
  musicPlayer.play().catch((error) => {
    if (error.name !== "NotAllowedError" && error.name !== "AbortError")
      toast("背景音乐加载失败");
  });
}

function updateMusicButton() {
  const playing = !musicPlayer.paused;

  musicToggle.setAttribute("aria-pressed", String(playing));

  musicToggle.title = (playing ? "暂停" : "播放") + "《情调之夜》";

  musicToggle.setAttribute("aria-label", musicToggle.title);
}

musicPlayer.addEventListener("playing", () => {
  musicUnlock.abort();
  updateMusicButton();
});

musicPlayer.addEventListener("pause", updateMusicButton);

musicToggle.addEventListener("click", () => {
  musicUnlock.abort();

  if (musicPlayer.paused) playMusic();
  else musicPlayer.pause();
});

for (const event of ["pointerup", "click", "keydown"]) {
  document.addEventListener(
    event,
    (e) => {
      if (e.isTrusted && !musicToggle.contains(e.target) && musicPlayer.paused)
        playMusic();
    },
    { capture: true, signal: musicUnlock.signal },
  );
}

playMusic();

function setExplore(open) {
  exploreToggle.setAttribute("aria-expanded", String(open));

  exploreToggle.title = open ? "收起更多操作" : "展开更多操作";

  exploreToggle.setAttribute("aria-label", exploreToggle.title);

  exploreActions.hidden = !open && !stage.classList.contains("immersive");
}

exploreToggle.addEventListener("click", () =>
  setExplore(exploreActions.hidden),
);

document.addEventListener(
  "pointerdown",
  (e) => {
    if (
      !exploreNav.contains(e.target) &&
      exploreToggle.getAttribute("aria-expanded") === "true"
    )
      setExplore(false);
  },
  true,
);

exploreNav.addEventListener("focusout", (e) => {
  if (e.relatedTarget && !exploreNav.contains(e.relatedTarget))
    setExplore(false);
});

const guide = $("#guide");

$("#help").addEventListener("click", () => {
  exploreToggle.focus({ preventScroll: true });
  setExplore(false);
  guide.showModal();
});

guide.addEventListener("click", (e) => {
  if (e.target === guide) guide.close();
});

window.addEventListener("keydown", (e) => {
  if (
    guide.open ||
    materials.contains(e.target) ||
    e.ctrlKey ||
    e.metaKey ||
    e.altKey ||
    e.repeat
  )
    return;

  if (e.code === "KeyR" || e.code === "Digit2") repair();

  if (
    e.code === "Digit1" &&
    (activeStockingGrab?.held || skirtDrapeSimulation.pinch)
  ) {
    if (activeStockingGrab?.pinned || dressPinned) {
      releaseGrab();
      return;
    }

    if (skirtDrapeSimulation.pinch) dressPinned = true;
    else activeStockingGrab.pinned = true;
    const id = activePointer;
    activePointer = null;
    keyboard = false;

    if (id !== null && canvas.hasPointerCapture(id))
      canvas.releasePointerCapture(id);

    $("#unpin").hidden = false;
    showStatus();
  }
});

onTap($("#unpin"), () => releaseGrab());

const expand = $("#expand");
function fullLabel() {
  const label =
    document.fullscreenElement || stage.classList.contains("expand-fallback")
      ? "退出全屏"
      : "全屏查看";
  expand.setAttribute("aria-label", label);
  expand.title = label;
}

expand.addEventListener("click", async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else if (stage.classList.contains("expand-fallback"))
      stage.classList.remove("expand-fallback");
    else if (stage.requestFullscreen) await stage.requestFullscreen();
    else stage.classList.add("expand-fallback");
  } catch {
    stage.classList.toggle("expand-fallback");
  }
  fullLabel();
});
document.addEventListener("fullscreenchange", fullLabel);

const immersiveToggle = $("#immersiveToggle");

function setImmersive(enabled) {
  if (enabled) {
    if (materials.open) materials.close();

    setZoomPanel(false);
  }

  stage.classList.toggle("immersive", enabled);

  setExplore(false);

  const label = enabled ? "退出沉浸模式" : "进入沉浸模式";

  immersiveToggle.title = label;
  immersiveToggle.setAttribute("aria-label", label);

  (enabled ? canvas : exploreToggle).focus({ preventScroll: true });
}

immersiveToggle.addEventListener("click", () =>
  setImmersive(!stage.classList.contains("immersive")),
);

window.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;

  if (stage.classList.contains("immersive")) {
    e.preventDefault();
    setImmersive(false);
  } else if (exploreToggle.getAttribute("aria-expanded") === "true") {
    setExplore(false);
    exploreToggle.focus();
  } else if (stage.classList.contains("expand-fallback")) {
    stage.classList.remove("expand-fallback");
    fullLabel();
  }
});

const stillAir = $("#stillAir");
stillAir.addEventListener("change", () => {
  if (!stillAir.checked) skirtDrapeSimulation.wake();
});

$("#sideLight").onchange = (e) =>
  (inspectionLight.value = Number(e.target.checked));

const windEpochMs = performance.now();

/**
 * Main `requestAnimationFrame` simulation and render loop:
 *  1. Computes clamped frame delta time (`PHYSICS_CONFIG.maxFrameDt`).
 *  2. Steps camera smoothing & keyboard drag targets.
 *  3. Runs fixed-timestep substeps (`PHYSICS_CONFIG.substepDt`) for stocking
 *     spring-damper physics and Verlet/PBD skirt cloth physics.
 *  4. Recomputes seam normals, strain shaders, glove pose, shadow maps, and renders.
 */
function runAnimationLoop(timestampMs) {
  requestAnimationFrame(runAnimationLoop);
  if (document.hidden) {
    lastFrameTimestampMs = 0;
    return;
  }

  const frameDt = lastFrameTimestampMs
    ? Math.min(
        (timestampMs - lastFrameTimestampMs) / 1000,
        PHYSICS_CONFIG.maxFrameDt,
      )
    : 1 / 60;

  // The idle hem needs fewer frames than a held or rebounding membrane.
  if (
    lastFrameTimestampMs &&
    !activeStockingGrab &&
    !skirtDrapeSimulation.active &&
    !orbit &&
    Math.abs(goalPitch - pitch) < 0.001 &&
    Math.abs(goalAngle - angle) < 0.001 &&
    timestampMs - lastFrameTimestampMs < 32
  ) {
    return;
  }

  lastFrameTimestampMs = timestampMs;
  totalElapsedSeconds += frameDt;

  const cameraSmoothFactor = reduced
    ? 1
    : 1 - Math.exp(-frameDt * (orbit ? 28 : 12));
  angle += (goalAngle - angle) * cameraSmoothFactor;
  pitch += (goalPitch - pitch) * cameraSmoothFactor;
  positionCamera();

  if (keyboard && activeStockingGrab?.held) {
    const horizontal =
      (keys.has("ArrowRight") ? 1 : 0) - (keys.has("ArrowLeft") ? 1 : 0);

    const vertical =
      (keys.has("ArrowUp") ? 1 : 0) - (keys.has("ArrowDown") ? 1 : 0);

    keyDelta.x += horizontal * Math.cos(angle) * frameDt * 0.5;
    keyDelta.z -= horizontal * Math.sin(angle) * frameDt * 0.5;
    keyDelta.y += vertical * frameDt * 0.5;
    updateGrabTargetFromPointer(keyDelta);
  }

  updateLegReflexPose(frameDt);

  physicsAccumulator += frameDt;
  const fixedSubstepDt = PHYSICS_CONFIG.substepDt;

  // Sample the wind on the display clock so low frame rates do not stretch its period.
  const windTimeSeconds = (timestampMs - windEpochMs) * 0.001;
  const effectiveWindStrength = stillAir.checked
    ? 0
    : (reduced ? 0.32 : 1) * PHYSICS_CONFIG.windStrength;

  while (physicsAccumulator >= fixedSubstepDt) {
    dressHull.clear();
    updateStockingPhysics(fixedSubstepDt);

    skirtDrapeSimulation.step(
      fixedSubstepDt,
      activeStockingGrab,
      Math.max(0, windTimeSeconds - physicsAccumulator + fixedSubstepDt),
      effectiveWindStrength,
    );

    physicsAccumulator -= fixedSubstepDt;
  }

  skirtDrapeSimulation.flush();

  body.rotation.z =
    clamp(-mannequinSway.x * 0.54 + reflex.balance * 0.018, -0.045, 0.045) +
    (reduced ? 0 : Math.sin(totalElapsedSeconds * 0.77) * 0.0022);

  body.position.x = Math.sin(body.rotation.z) * 0.22;
  body.updateMatrixWorld(true);

  if (activeStockingGrab) {
    updateContactSkinRelief(activeStockingGrab);
    updateClothMeshStrain(activeStockingGrab);

    for (const leg of activeStockingGrab.meshLegs) {
      const clothGeom = leg.cloth.geometry;
      clothGeom.computeVertexNormals();
      closeNormalSeam(clothGeom, leg.U, leg.V);
    }

    joinKnitNormals(joinedStitches);
  }

  poseHand(frameDt);

  showTension(fabricTension);

  silkLightPhase.value = reduced ? 0 : (timestampMs * 0.00068) % TAU;

  yarnShadows();
  renderer.render(scene, camera);
}

// Initialize interactive Lab Control Panel with live PHYSICS_CONFIG tuning sliders,
// No-Texture Mode, Wireframe toggle, and Scene Object Manager.
initLabControls({
  scene,
  bodyGroup: body,
  physicsConfig: PHYSICS_CONFIG,
  onPhysicsChange: () => skirtDrapeSimulation.wake(),
  layerSpawner: {
    spawnNetLayer: createCustomNetLayer,
  },
  onTextureEdited: () => yarnShadows(true),
  shadowControls: {
    get skirtShadow() {
      return shadowState.skirtContactShadow;
    },
    setSkirtShadow(enabled) {
      shadowState.skirtContactShadow = Boolean(enabled);
      updateEdgeShadow(skirt.geometry.attributes.position, skirtColumns);
    },
    get yarnShadow() {
      return shadowState.stockingYarnShadow;
    },
    setYarnShadow(enabled) {
      shadowState.stockingYarnShadow = Boolean(enabled);
      yarnShadows(true);
    },
  },
});

requestAnimationFrame(runAnimationLoop);
