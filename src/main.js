import "./styles.css";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { DRACOLoader } from "three/examples/jsm/loaders/DRACOLoader.js";
import { MeshoptDecoder } from "three/examples/jsm/libs/meshopt_decoder.module.js";
import {
  acceleratedRaycast,
  computeBoundsTree,
  disposeBoundsTree,
} from "three-mesh-bvh";
import { VehiclePhysics } from "./VehiclePhysics.js";
import { GestureController } from "./GestureController.js";

THREE.Mesh.prototype.raycast = acceleratedRaycast;
THREE.BufferGeometry.prototype.computeBoundsTree = computeBoundsTree;
THREE.BufferGeometry.prototype.disposeBoundsTree = disposeBoundsTree;

const canvas = document.querySelector("#scene-canvas");
const loading = document.querySelector("#loading");
const loadingText = document.querySelector("#loading-text");
const speedReadout = document.querySelector("#speed-readout");
const gestureReadout = document.querySelector("#gesture-readout");
const steerReadout = document.querySelector("#steer-readout");
const manualState = document.querySelector("#manual-state");
const throttleSlider = document.querySelector("#throttle-slider");
const brakeSlider = document.querySelector("#brake-slider");
const reverseSlider = document.querySelector("#reverse-slider");
const steerSlider = document.querySelector("#steer-slider");
const throttleValue = document.querySelector("#throttle-value");
const brakeValue = document.querySelector("#brake-value");
const reverseValue = document.querySelector("#reverse-value");
const steerValue = document.querySelector("#steer-value");
const query = new URLSearchParams(window.location.search);
const cameraDisabled = query.get("camera") === "off";
const demoDrive = query.get("drive") === "demo";
const assetPath = (path) =>
  `${import.meta.env.BASE_URL}${path.replace(/^\/+/, "")}`;

const renderer = new THREE.WebGLRenderer({
  canvas,
  antialias: true,
  powerPreference: "high-performance",
});
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.55));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x101821);
scene.fog = new THREE.FogExp2(0x101821, 0.018);

const camera = new THREE.PerspectiveCamera(
  54,
  window.innerWidth / window.innerHeight,
  0.05,
  1200,
);
camera.position.set(0, 7, -12);

const physics = new VehiclePhysics();
const vehicleRoot = new THREE.Group();
vehicleRoot.name = "VehicleRoot";
scene.add(vehicleRoot);

const keys = new Set();
const raycaster = new THREE.Raycaster();
raycaster.firstHitOnly = true;
const down = new THREE.Vector3(0, -1, 0);
const manualInput = {
  throttle: 0,
  brake: 0,
  reverse: 0,
  steer: 0,
  active: false,
};

let terrain = null;
let terrainBounds = null;
let terrainMeshes = [];
let vehicleVisual = null;
let vehicleSize = new THREE.Vector3(1, 1, 1);
let followDistance = 8;
let followHeight = 4;
let lastFrameTime = performance.now();
let gestureFallbackLabel = "";

const gesture = new GestureController({
  video: document.querySelector("#gesture-video"),
  canvas: document.querySelector("#gesture-overlay"),
  stateEl: document.querySelector("#gesture-state"),
  fpsEl: document.querySelector("#detector-fps"),
  readoutEl: gestureReadout,
});

init();

async function init() {
  setupLights();
  setupKeyboard();
  setupManualControls();
  setupResize();

  try {
    await loadWorld();
  } catch (error) {
    console.error(error);
    loadingText.textContent = error.message || "初始化失败";
  } finally {
    loading.classList.add("hidden");
  }

  lastFrameTime = performance.now();
  animate();

  if (cameraDisabled) {
    gestureFallbackLabel = "摄像头待机";
    gesture.setState("摄像头待机", "idle");
    gestureReadout.textContent = "摄像头待机";
    return;
  }

  gesture.start().catch((error) => {
    console.error(error);
    gestureFallbackLabel = getGestureStartupErrorLabel(error);
    gestureReadout.textContent = gestureFallbackLabel;
    const detail =
      error?.stage === "runtime" && error?.message
        ? `手骨模型失败: ${error.message}`
        : gestureFallbackLabel;
    gesture.setState(detail, "error");
  });
}

function setupLights() {
  const hemi = new THREE.HemisphereLight(0xaed8ff, 0x2f382d, 1.35);
  scene.add(hemi);

  const sun = new THREE.DirectionalLight(0xffffff, 3.2);
  sun.position.set(-12, 18, -8);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.camera.near = 1;
  sun.shadow.camera.far = 80;
  sun.shadow.camera.left = -42;
  sun.shadow.camera.right = 42;
  sun.shadow.camera.top = 42;
  sun.shadow.camera.bottom = -42;
  scene.add(sun);
}

async function loadWorld() {
  const manager = new THREE.LoadingManager();
  manager.onProgress = (url, loaded, total) => {
    const file = url.split("/").pop();
    loadingText.textContent = `${file} ${loaded}/${total}`;
  };

  const loader = new GLTFLoader(manager);
  const draco = new DRACOLoader();
  draco.setDecoderPath(assetPath("vendor/draco/"));
  draco.setDecoderConfig({ type: "wasm" });
  loader.setDRACOLoader(draco);
  loader.setMeshoptDecoder(MeshoptDecoder);

  loadingText.textContent = "载入场景";
  const terrainGltf = await loader.loadAsync(assetPath("models/Terrain.glb"));
  terrain = terrainGltf.scene;
  terrain.name = "Terrain";
  normalizeTerrain(terrain);
  scene.add(terrain);
  terrain.updateMatrixWorld(true);
  terrainBounds = new THREE.Box3().setFromObject(terrain);
  terrainMeshes = collectCollisionMeshes(terrain);

  loadingText.textContent = "载入小车";
  const tankGltf = await loader.loadAsync(assetPath("models/tank.glb"));
  vehicleVisual = tankGltf.scene;
  vehicleVisual.name = "TankVisual";
  vehicleRoot.add(vehicleVisual);
  normalizeVehicle(vehicleVisual, terrainBounds);

  const spawn = chooseSpawnPoint() ?? sampleGround(0, 0) ?? {
    point: new THREE.Vector3(0, terrainBounds.max.y + 0.2, 0),
    normal: new THREE.Vector3(0, 1, 0),
  };
  physics.configureFromVehicleSize(vehicleSize);
  const spawnHeading = chooseSpawnHeading(spawn);
  physics.reset(
    spawn.point.x,
    spawn.point.y + physics.rideHeight,
    spawn.point.z,
    spawnHeading,
  );
  physics.groundNormal.copy(spawn.normal);
  physics.applyTo(vehicleRoot);

  followDistance = Math.max(5, vehicleSize.z * 4.5);
  followHeight = Math.max(2.8, vehicleSize.y * 3.2);
  updateCamera(1);
}

function normalizeTerrain(root) {
  root.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(root);
  const center = box.getCenter(new THREE.Vector3());
  root.position.x -= center.x;
  root.position.z -= center.z;
  root.position.y -= box.min.y;

  root.traverse((object) => {
    if (!object.isMesh) return;
    object.castShadow = false;
    object.receiveShadow = true;
    object.frustumCulled = true;
    if (object.material) {
      object.material.depthWrite = true;
      object.material.needsUpdate = true;
    }
  });
}

function collectCollisionMeshes(root) {
  const meshes = [];
  root.updateMatrixWorld(true);
  root.traverse((object) => {
    if (!object.isMesh || !object.geometry?.attributes?.position) return;
    object.geometry.computeBoundsTree();
    meshes.push(object);
  });
  return meshes;
}

function normalizeVehicle(root, bounds) {
  root.updateMatrixWorld(true);
  let box = new THREE.Box3().setFromObject(root);
  let size = box.getSize(new THREE.Vector3());

  if (size.x > size.z * 1.2) {
    root.rotation.y = -Math.PI / 2;
  }

  root.traverse((object) => {
    if (!object.isMesh) return;
    object.castShadow = true;
    object.receiveShadow = true;
    if (object.material) {
      object.material.envMapIntensity = 0.85;
      object.material.needsUpdate = true;
    }
  });

  root.updateMatrixWorld(true);
  box = new THREE.Box3().setFromObject(root);
  size = box.getSize(new THREE.Vector3());

  const terrainSize = bounds.getSize(new THREE.Vector3());
  const terrainMin = Math.max(Math.min(terrainSize.x, terrainSize.z), 1);
  const vehicleLength = Math.max(size.x, size.z, 0.01);
  const ratio = vehicleLength / terrainMin;

  if (ratio < 0.035 || ratio > 0.18) {
    const targetLength = clamp(terrainMin * 0.085, 1.4, 6.5);
    root.scale.multiplyScalar(targetLength / vehicleLength);
  }

  root.updateMatrixWorld(true);
  box = new THREE.Box3().setFromObject(root);
  const center = box.getCenter(new THREE.Vector3());
  root.position.x -= center.x;
  root.position.z -= center.z;
  root.position.y -= box.min.y;

  root.updateMatrixWorld(true);
  box = new THREE.Box3().setFromObject(root);
  vehicleSize = box.getSize(new THREE.Vector3());
}

function sampleGround(x, z) {
  if (!terrainBounds || !terrainMeshes.length) return null;
  const origin = new THREE.Vector3(x, terrainBounds.max.y + 80, z);
  raycaster.set(origin, down);
  raycaster.near = 0;
  raycaster.far = terrainBounds.max.y - terrainBounds.min.y + 160;
  const hits = raycaster.intersectObjects(terrainMeshes, false);
  if (!hits.length) return null;

  const hit = hits[0];
  const normalMatrix = new THREE.Matrix3().getNormalMatrix(hit.object.matrixWorld);
  const normal = hit.face.normal.clone().applyNormalMatrix(normalMatrix).normalize();
  return { point: hit.point, normal };
}

function chooseSpawnPoint() {
  if (!terrainBounds) return null;

  const size = terrainBounds.getSize(new THREE.Vector3());
  const candidates = [];
  const steps = 15;
  const spanX = size.x * 0.82;
  const spanZ = size.z * 0.82;

  for (let ix = 0; ix < steps; ix += 1) {
    for (let iz = 0; iz < steps; iz += 1) {
      const x = terrainBounds.min.x + size.x * 0.09 + (spanX * ix) / (steps - 1);
      const z = terrainBounds.min.z + size.z * 0.09 + (spanZ * iz) / (steps - 1);
      const hit = sampleGround(x, z);
      if (!hit || hit.normal.y < 0.72) continue;

      const centerBias = Math.hypot(x, z);
      candidates.push({ ...hit, centerBias });
    }
  }

  if (!candidates.length) return null;

  const heights = candidates.map((candidate) => candidate.point.y).sort((a, b) => a - b);
  const lowCutoff = heights[Math.floor(heights.length * 0.28)] + 0.45;
  const lowGround = candidates.filter((candidate) => candidate.point.y <= lowCutoff);
  const pool = lowGround.length ? lowGround : candidates;
  const probeRadius = clamp(Math.min(size.x, size.z) * 0.038, 1.4, 5.5);

  for (const candidate of pool) {
    candidate.openScore = scoreSpawnArea(candidate, probeRadius);
  }

  pool.sort(
    (a, b) =>
      b.openScore - a.openScore ||
      a.point.y - b.point.y ||
      a.centerBias - b.centerBias,
  );
  return pool[0];
}

function scoreSpawnArea(candidate, radius) {
  const offsets = [
    [0, 0],
    [radius, 0],
    [-radius, 0],
    [0, radius],
    [0, -radius],
    [radius * 0.7, radius * 0.7],
    [-radius * 0.7, radius * 0.7],
    [radius * 0.7, -radius * 0.7],
    [-radius * 0.7, -radius * 0.7],
  ];

  let score = 0;
  for (const [dx, dz] of offsets) {
    const hit = sampleGround(candidate.point.x + dx, candidate.point.z + dz);
    if (!hit) continue;
    const sameLevel = Math.abs(hit.point.y - candidate.point.y) < 0.62;
    if (sameLevel && hit.normal.y > 0.72) score += 1;
  }
  return score;
}

function chooseSpawnHeading(spawn) {
  const headings = [0, Math.PI / 2, Math.PI, -Math.PI / 2];
  const distances = [1.8, 3.6, 5.4];
  let bestHeading = 0;
  let bestScore = -Infinity;

  for (const heading of headings) {
    let score = 0;
    for (const distance of distances) {
      for (const direction of [1, -1]) {
        const x = spawn.point.x + Math.sin(heading) * distance * direction;
        const z = spawn.point.z + Math.cos(heading) * distance * direction;
        const hit = sampleGround(x, z);
        if (!hit) continue;
        const sameLevel = Math.abs(hit.point.y - spawn.point.y) < 0.72;
        if (sameLevel && hit.normal.y > 0.72) score += 1;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestHeading = heading;
    }
  }

  return bestHeading;
}

function setupKeyboard() {
  window.addEventListener("keydown", (event) => {
    keys.add(event.code);
  });
  window.addEventListener("keyup", (event) => {
    keys.delete(event.code);
  });
}

function setupManualControls() {
  const update = () => {
    manualInput.throttle = Number(throttleSlider.value) / 100;
    manualInput.brake = Number(brakeSlider.value) / 100;
    manualInput.reverse = Number(reverseSlider.value) / 100;
    manualInput.steer = Number(steerSlider.value) / 100;
    manualInput.active =
      manualInput.throttle > 0.01 ||
      manualInput.brake > 0.01 ||
      manualInput.reverse > 0.01 ||
      Math.abs(manualInput.steer) > 0.01;

    throttleValue.textContent = `${Math.round(manualInput.throttle * 100)}%`;
    brakeValue.textContent = `${Math.round(manualInput.brake * 100)}%`;
    reverseValue.textContent = `${Math.round(manualInput.reverse * 100)}%`;
    steerValue.textContent = `${Math.round(manualInput.steer * 100)}%`;
    manualState.textContent = getManualStateLabel();
  };

  for (const slider of [
    throttleSlider,
    brakeSlider,
    reverseSlider,
    steerSlider,
  ]) {
    slider.addEventListener("input", update);
  }
  update();
}

function setupResize() {
  window.addEventListener("resize", () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.55));
    renderer.setSize(window.innerWidth, window.innerHeight);
  });
}

function getInput() {
  const command = gesture.getCommand();
  const label = gestureFallbackLabel || command.label;
  const gestureControlActive = Boolean(command.controlActive);
  const manualTakeover = manualInput.active && !gestureControlActive;
  let throttle = command.throttle;
  let brake = command.brake;
  let steer = command.steer;

  if (keys.has("KeyW") || keys.has("ArrowUp")) {
    throttle = 1;
    brake = 0;
  }
  if (keys.has("KeyS") || keys.has("ArrowDown")) {
    throttle = 0;
    brake = 1;
  }
  if (keys.has("KeyA") || keys.has("ArrowLeft")) {
    steer = -1;
  }
  if (keys.has("KeyD") || keys.has("ArrowRight")) {
    steer = 1;
  }

  if (manualTakeover) {
    throttle =
      manualInput.brake > 0.02
        ? 0
        : clamp(manualInput.throttle - manualInput.reverse, -1, 1);
    brake = manualInput.brake;
    steer = manualInput.steer;
  }

  if (manualInput.active) {
    manualState.textContent = gestureControlActive
      ? "手势优先"
      : getManualStateLabel();
  }

  if (demoDrive) {
    throttle = 1;
    brake = 0;
    steer = Math.sin(performance.now() * 0.0012) * 0.35;
  }

  return {
    throttle,
    brake,
    steer,
    label: manualTakeover ? "滑块接管" : label,
  };
}

function animate() {
  requestAnimationFrame(animate);
  const now = performance.now();
  const dt = (now - lastFrameTime) / 1000;
  lastFrameTime = now;
  const input = getInput();
  const ground = sampleGround(physics.position.x, physics.position.z);

  physics.update(dt, input, ground, terrainBounds);
  physics.applyTo(vehicleRoot);
  updateCamera(dt);
  updateHud(input);

  renderer.render(scene, camera);
}

function updateCamera(dt) {
  const forward = physics.getForwardVector(new THREE.Vector3());
  const target = physics.position
    .clone()
    .add(new THREE.Vector3(0, Math.max(vehicleSize.y * 0.62, 0.8), 0));
  const desired = target
    .clone()
    .addScaledVector(forward, -followDistance)
    .add(new THREE.Vector3(0, followHeight, 0));
  const cameraTarget = resolveCameraPosition(target, desired);

  const alpha = 1 - Math.exp(-4.2 * dt);
  camera.position.lerp(cameraTarget, alpha);
  camera.lookAt(target);
}

function resolveCameraPosition(target, desired) {
  if (!terrainMeshes.length) return desired;

  const direction = desired.clone().sub(target);
  const distance = direction.length();
  if (distance < 0.1) return desired;

  direction.normalize();
  raycaster.set(target, direction);
  raycaster.near = 0.25;
  raycaster.far = distance;
  const hits = raycaster.intersectObjects(terrainMeshes, false);
  if (!hits.length) return desired;

  const resolvedDistance = Math.max(1.2, hits[0].distance - 0.55);
  return target.clone().addScaledVector(direction, resolvedDistance);
}

function updateHud(input) {
  const direction = physics.speed < -0.03 ? "后退 " : "";
  speedReadout.textContent = `${direction}${Math.abs(physics.speed * 3.6).toFixed(1)} km/h`;
  gestureReadout.textContent = input.label || "待机";
  steerReadout.textContent = `${Math.round(physics.steer * 100)}%`;
}

function getManualStateLabel() {
  if (!manualInput.active) return "待机";
  if (manualInput.brake > 0.02) return "制动中";
  if (manualInput.reverse > manualInput.throttle + 0.01) return "后退中";
  if (manualInput.throttle > manualInput.reverse + 0.01) return "前进中";
  return "接管中";
}

function getGestureStartupErrorLabel(error) {
  if (error?.name === "NotAllowedError") return "请允许摄像头";
  if (error?.name === "NotFoundError") return "未找到摄像头";
  if (error?.name === "NotReadableError") return "摄像头被占用";
  if (error?.stage === "camera") return error.message || "摄像头不可用";
  if (error?.stage === "runtime") return "手骨模型失败";
  return `手骨启动失败`;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}
