import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import type { ViewMode } from './state';

/**
 * Forge's viewer. World = model space: millimetres, Z up, build plate at z = 0 centred on the
 * origin (the mesh worker always seats models that way).
 */
export class ForgeScene {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  readonly controls: OrbitControls;
  private bed = new THREE.Group();
  private modelRoot = new THREE.Group();
  private supports: THREE.LineSegments | null = null;
  /** Support fins joined to the model (support-fins), drawn in a warm tone so they read as support. */
  private fins: THREE.Mesh | null = null;
  private finsToken = 0;
  private originalMaterials = new Map<THREE.Mesh, THREE.Material | THREE.Material[]>();
  private textured = false;
  private mode: ViewMode = 'standard';
  private raf = 0;
  private ray = new THREE.Raycaster();
  private dark = false;
  onFrame: (() => void) | null = null;
  modelBox = new THREE.Box3();
  private loadToken = 0;

  constructor(private host: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    host.appendChild(this.renderer.domElement);

    THREE.Object3D.DEFAULT_UP.set(0, 0, 1);
    this.camera = new THREE.PerspectiveCamera(35, 1, 0.5, 20000);
    this.camera.up.set(0, 0, 1);
    this.camera.position.set(260, -320, 220);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.screenSpacePanning = true;
    this.controls.target.set(0, 0, 60);

    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    const hemi = new THREE.HemisphereLight(0xffffff, 0x8a8578, 0.55);
    const key = new THREE.DirectionalLight(0xffffff, 1.6);
    key.position.set(-180, -260, 420);
    const rim = new THREE.DirectionalLight(0xfff1e6, 0.6);
    rim.position.set(260, 300, 160);
    this.scene.add(hemi, key, rim, this.bed, this.modelRoot);

    this.setBed([256, 256, 256]);
    this.fit();
    const ro = new ResizeObserver(() => this.resize());
    ro.observe(host);
    this.resize();
    const loop = () => {
      this.raf = requestAnimationFrame(loop);
      this.controls.update();
      // looking from below: the plate would hide the model's underside (where supports go)
      const below = this.camera.position.z < -0.5;
      for (const c of this.bed.children) if ((c as THREE.Mesh).userData?.bed) c.visible = !below;
      this.renderer.render(this.scene, this.camera);
      this.onFrame?.();
    };
    loop();
  }

  dispose() {
    cancelAnimationFrame(this.raf);
    this.controls.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }

  resize() {
    const w = this.host.clientWidth || 1;
    const h = this.host.clientHeight || 1;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  setDark(dark: boolean) {
    this.dark = dark;
    this.setBed(this.bedSize);
  }

  private bedSize: [number, number, number] = [256, 256, 256];
  setBed(size: [number, number, number], visible = true) {
    this.bedSize = size;
    this.bed.clear();
    this.bed.visible = visible;
    const [w, d, h] = size;
    const plateColor = this.dark ? 0x232321 : 0xefede8;
    const lineColor = this.dark ? 0x3a3935 : 0xd9d6ce;
    const plate = new THREE.Mesh(
      new THREE.BoxGeometry(w, d, 1.2),
      new THREE.MeshStandardMaterial({ color: plateColor, roughness: 0.92, metalness: 0 }),
    );
    plate.position.z = -0.61;
    plate.receiveShadow = true;
    plate.userData.bed = true;
    this.bed.add(plate);
    const pts: number[] = [];
    for (let x = -w / 2; x <= w / 2 + 0.01; x += 10) pts.push(x, -d / 2, 0.02, x, d / 2, 0.02);
    for (let y = -d / 2; y <= d / 2 + 0.01; y += 10) pts.push(-w / 2, y, 0.02, w / 2, y, 0.02);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    this.bed.add(new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: lineColor, transparent: true, opacity: 0.8 })));
    const vol = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(w, d, h)),
      new THREE.LineBasicMaterial({ color: lineColor, transparent: true, opacity: 0.35 }),
    );
    vol.position.z = h / 2;
    this.bed.add(vol);
  }

  setBedVisible(v: boolean) {
    this.bed.visible = v;
  }

  private loading: Promise<void> = Promise.resolve();
  /** Resolves when the most recent loadModel call has finished. */
  ready(): Promise<void> {
    return this.loading;
  }

  loadModel(url: string | null, fit: boolean): Promise<void> {
    this.loading = this.doLoad(url, fit).catch((e) => {
      throw e;
    });
    return this.loading;
  }

  private async doLoad(url: string | null, fit: boolean): Promise<void> {
    const token = ++this.loadToken;
    if (!url) {
      this.clearModel();
      return;
    }
    const gltf = await new GLTFLoader().loadAsync(url);
    if (token !== this.loadToken) return;
    this.clearModel();
    this.textured = false;
    gltf.scene.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      if (!m.geometry.attributes.normal) m.geometry.computeVertexNormals();
      const mats = Array.isArray(m.material) ? m.material : [m.material];
      // textured, painted (vertex colours) or a solid colour (a 3MF part in its filament colour); untinted white = plain mesh
      if (mats.some((mt: any) => mt.map || mt.vertexColors || (mt.color && mt.color.getHex() !== 0xffffff))) this.textured = true;
      this.originalMaterials.set(m, m.material);
      m.castShadow = true;
    });
    this.heatReady = { thickness: false, overhang: false };
    this.diffAttr.clear();
    this.endPaint();
    this.heatAttr.thickness.clear();
    this.heatAttr.overhang.clear();
    this.modelRoot.add(gltf.scene);
    this.modelRoot.updateMatrixWorld(true);
    this.modelBox.setFromObject(this.modelRoot);
    this.applyMode(this.mode);
    if (fit) this.fit();
  }

  private clearModel() {
    this.modelRoot.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.isMesh) m.geometry.dispose();
    });
    this.modelRoot.clear();
    this.originalMaterials.clear();
    this.modelBox.makeEmpty();
  }

  hasModel() {
    return !this.modelBox.isEmpty();
  }

  applyMode(mode: ViewMode) {
    this.mode = mode;
    const clay = new THREE.MeshStandardMaterial({ color: this.dark ? 0xc9c5bc : 0xd8d4cb, roughness: 0.62, metalness: 0.02 });
    if (this.toolpaths) this.toolpaths.visible = mode === 'layers';
    if (mode === 'overhang' && !this.heatReady.overhang) this.computeOverhang();
    for (const [mesh, orig] of this.originalMaterials) {
      if (mode === 'diff') {
        const attr = this.diffAttr.get(mesh);
        if (attr) {
          mesh.geometry.setAttribute('color', attr);
          mesh.material = this.heatMaterial;
        } else mesh.material = clay;
        continue;
      }
      if (mode === 'thickness' || mode === 'overhang') {
        const attr = this.heatAttr[mode].get(mesh);
        if (attr) {
          mesh.geometry.setAttribute('color', attr);
          mesh.material = this.heatMaterial;
        } else mesh.material = clay;
        continue;
      }
      if (mode === 'layers') {
        // ghost the model so the toolpaths read clearly
        mesh.material = new THREE.MeshStandardMaterial({ color: 0xd8d4cb, transparent: true, opacity: 0.12, depthWrite: false });
        continue;
      }
      if (mode === 'standard') mesh.material = this.textured ? orig : clay;
      else if (mode === 'clay') mesh.material = clay;
      else if (mode === 'normals') mesh.material = new THREE.MeshNormalMaterial();
      else if (mode === 'wireframe')
        mesh.material = new THREE.MeshBasicMaterial({ color: this.dark ? 0x9c988e : 0x55524b, wireframe: true, transparent: true, opacity: 0.55 });
      else if (mode === 'xray')
        mesh.material = new THREE.MeshStandardMaterial({ color: 0xd8d4cb, roughness: 0.5, transparent: true, opacity: 0.32, depthWrite: false });
    }
  }

  isTextured() {
    return this.textured;
  }

  /** Bounding box of what is actually on screen: the exploded assembly when shown, else the model. */
  private visibleBox(): THREE.Box3 {
    if (this.assemblyParts.length) {
      this.assemblyRoot.updateMatrixWorld(true);
      const b = new THREE.Box3().setFromObject(this.assemblyRoot);
      if (!b.isEmpty()) return b;
    }
    return this.modelBox.isEmpty() ? new THREE.Box3(new THREE.Vector3(-60, -60, 0), new THREE.Vector3(60, 60, 120)) : this.modelBox;
  }

  fit(view: string = 'iso') {
    const box = this.visibleBox();
    const c = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const r = Math.max(size.length() / 2, 20);
    // fit the bounding sphere inside whichever field of view is narrower (tall, thin viewers are width-limited)
    const vHalf = THREE.MathUtils.degToRad(this.camera.fov / 2);
    const hHalf = Math.atan(Math.tan(vHalf) * this.camera.aspect);
    const dist = (r / Math.sin(Math.min(vHalf, hHalf))) * 1.12;
    const dirs: Record<string, [number, number, number]> = {
      iso: [0.62, -0.95, 0.55],
      front: [0, -1, 0.04],
      back: [0, 1, 0.04],
      left: [-1, 0, 0.04],
      right: [1, 0, 0.04],
      top: [0.0001, -0.0001, 1],
      bottom: [0.0001, 0.0001, -1],
    };
    const d = new THREE.Vector3(...(dirs[view] ?? dirs.iso)).normalize();
    this.camera.position.copy(c).addScaledVector(d, dist);
    this.controls.target.copy(c);
    this.camera.near = Math.max(0.5, dist / 200);
    this.camera.far = dist * 20;
    this.camera.updateProjectionMatrix();
    this.controls.update();
  }

  /** Move the camera to look closely at a point, keeping the current viewing direction. */
  flyTo(p: [number, number, number]) {
    const target = new THREE.Vector3(...p);
    const dir = this.camera.position.clone().sub(this.controls.target).normalize();
    const r = this.modelBox.isEmpty() ? 60 : this.modelBox.getSize(new THREE.Vector3()).length() / 2;
    const dist = THREE.MathUtils.clamp(r * 0.7, 30, 220);
    this.controls.target.copy(target);
    this.camera.position.copy(target).addScaledVector(dir, dist);
    this.camera.near = Math.max(0.1, dist / 200);
    this.camera.updateProjectionMatrix();
    this.controls.update();
  }

  /** Support toolpaths from the slicer: Float32 [x1, y1, x2, y2, z] per segment. */
  setSupports(data: Float32Array | null) {
    if (this.supports) {
      this.supports.geometry.dispose();
      this.scene.remove(this.supports);
      this.supports = null;
    }
    if (!data || data.length < 5) return;
    const n = Math.floor(data.length / 5);
    const pos = new Float32Array(n * 6);
    for (let i = 0; i < n; i++) {
      const o = i * 5;
      pos.set([data[o], data[o + 1], data[o + 4], data[o + 2], data[o + 3], data[o + 4]], i * 6);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    this.supports = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0xff8a3d, transparent: true, opacity: 0.85 }));
    this.scene.add(this.supports);
  }

  setSupportsVisible(v: boolean) {
    if (this.supports) this.supports.visible = v;
    if (this.fins) this.fins.visible = v;
  }

  /** Show support fins (an STL in model coordinates), or remove them with null. */
  async setFins(url: string | null, visible = true) {
    const token = ++this.finsToken;
    if (this.fins) {
      this.scene.remove(this.fins);
      this.fins.geometry.dispose();
      this.fins = null;
    }
    if (!url) return;
    const geo = await new STLLoader().loadAsync(url);
    if (token !== this.finsToken) {
      geo.dispose();
      return;
    }
    geo.computeVertexNormals();
    this.fins = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: 0xe8a45a, roughness: 0.55, metalness: 0, transparent: true, opacity: 0.92 }));
    this.fins.castShadow = true;
    this.fins.visible = visible;
    this.scene.add(this.fins);
  }

  /** Raycast the model at client coordinates. */
  pick(clientX: number, clientY: number): { point: THREE.Vector3; normal: THREE.Vector3 } | null {
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    this.ray.setFromCamera(ndc, this.camera);
    const hit = this.ray.intersectObject(this.modelRoot, true)[0];
    if (!hit || !hit.face) return null;
    const normal = hit.face.normal.clone().transformDirection(hit.object.matrixWorld).normalize();
    return { point: hit.point.clone(), normal };
  }

  /** Screen position of a model-space point and whether the model hides it. */
  project(p: [number, number, number]): { x: number; y: number; visible: boolean; occluded: boolean } {
    const v = new THREE.Vector3(...p);
    const s = v.clone().project(this.camera);
    const w = this.renderer.domElement.clientWidth;
    const h = this.renderer.domElement.clientHeight;
    const visible = s.z < 1 && Math.abs(s.x) <= 1.1 && Math.abs(s.y) <= 1.1;
    let occluded = false;
    if (visible) {
      const dir = v.clone().sub(this.camera.position);
      const dist = dir.length();
      this.ray.set(this.camera.position, dir.normalize());
      const hit = this.ray.intersectObject(this.modelRoot, true)[0];
      occluded = !!hit && hit.distance < dist - 1.0;
    }
    return { x: ((s.x + 1) / 2) * w, y: ((1 - s.y) / 2) * h, visible, occluded };
  }

  // ------------------------------------------------------------ heat maps

  private heatReady: Record<'thickness' | 'overhang', boolean> = { thickness: false, overhang: false };
  private heatAttr: Record<'thickness' | 'overhang', Map<THREE.Mesh, THREE.BufferAttribute>> = { thickness: new Map(), overhang: new Map() };
  private heatMaterial = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6, metalness: 0 });

  /** Colours: red = can't print, orange = risky, yellow = borderline, sage = fine. */
  private static ramp(t: number): [number, number, number] {
    // t: 0 (worst) … 1 (fine)
    const stops: [number, [number, number, number]][] = [
      [0, [0.86, 0.16, 0.16]],
      [0.33, [0.98, 0.55, 0.15]],
      [0.66, [0.96, 0.84, 0.3]],
      [1, [0.62, 0.74, 0.6]],
    ];
    for (let i = 1; i < stops.length; i++) {
      if (t <= stops[i][0]) {
        const [a, ca] = stops[i - 1];
        const [b, cb] = stops[i];
        const k = (t - a) / (b - a);
        return [ca[0] + (cb[0] - ca[0]) * k, ca[1] + (cb[1] - ca[1]) * k, ca[2] + (cb[2] - ca[2]) * k];
      }
    }
    return stops[stops.length - 1][1];
  }

  /** Per-vertex wall thickness (mm), same vertex order as the loaded GLB. */
  setThickness(data: Float32Array | null, nozzleMm = 0.4) {
    this.heatAttr.thickness.clear();
    this.heatReady.thickness = false;
    if (!data) return;
    let offset = 0;
    for (const mesh of this.originalMaterials.keys()) {
      const n = mesh.geometry.attributes.position.count;
      if (offset + n > data.length) return; // vertex order mismatch: refuse to show wrong colours
      const col = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) {
        const t = data[offset + i];
        // nozzle → 0, 3 × nozzle and up → 1
        const k = THREE.MathUtils.clamp((t - nozzleMm) / (2 * nozzleMm), 0, 1);
        col.set(ForgeScene.ramp(k), i * 3);
      }
      offset += n;
      this.heatAttr.thickness.set(mesh, new THREE.BufferAttribute(col, 3));
    }
    this.heatReady.thickness = true;
    if (this.mode === 'thickness') this.applyMode('thickness');
  }

  private computeOverhang() {
    this.heatAttr.overhang.clear();
    const cos45 = Math.cos(THREE.MathUtils.degToRad(45));
    for (const mesh of this.originalMaterials.keys()) {
      const pos = mesh.geometry.attributes.position;
      const nrm = mesh.geometry.attributes.normal;
      const n = pos.count;
      const col = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) {
        const nz = nrm.getZ(i);
        const z = pos.getZ(i);
        // d = 1 faces straight down (worst). Faces more than 45° past vertical need support.
        const d = -nz;
        let k = 1;
        if (z > 0.3 && d > 0.5) {
          k = d >= cos45 ? 0.33 * (1 - (d - cos45) / (1 - cos45)) : 0.33 + (0.33 * (cos45 - d)) / (cos45 - 0.5);
        }
        col.set(ForgeScene.ramp(k), i * 3);
      }
      this.heatAttr.overhang.set(mesh, new THREE.BufferAttribute(col, 3));
    }
    this.heatReady.overhang = true;
  }

  hasThickness() {
    return this.heatReady.thickness;
  }

  // ------------------------------------------------------------ version compare (diff heat map)

  private diffAttr = new Map<THREE.Mesh, THREE.BufferAttribute>();

  /** Per-vertex distance (mm) of the shown version to another version; red = changed most. */
  setDiff(data: Float32Array | null, maxMm = 1) {
    this.diffAttr.clear();
    if (!data) return;
    let offset = 0;
    for (const mesh of this.originalMaterials.keys()) {
      const n = mesh.geometry.attributes.position.count;
      if (offset + n > data.length) return;
      const col = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) col.set(ForgeScene.ramp(1 - THREE.MathUtils.clamp(data[offset + i] / Math.max(0.05, maxMm), 0, 1)), i * 3);
      offset += n;
      this.diffAttr.set(mesh, new THREE.BufferAttribute(col, 3));
    }
    if (this.mode === 'diff') this.applyMode('diff');
  }

  // ------------------------------------------------------------ AMS colour painting

  private paintMesh: THREE.Mesh | null = null; // non-indexed copy: face i = vertices 3i..3i+2
  private paintFaces: Uint8Array | null = null; // slot index per face (0 = slot 1)
  private paintColors: THREE.Color[] = [];
  private faceCenters: Float32Array | null = null;
  private faceNormals: Float32Array | null = null;
  private faceAdj: Int32Array | null = null; // 3 neighbours per face (−1 = none)

  /** Start painting: builds a per-face coloured copy of the model. */
  beginPaint(faces: Uint8Array | null, colors: string[]) {
    const src = [...this.originalMaterials.keys()][0];
    if (!src) return 0;
    const geo = src.geometry.index ? src.geometry.toNonIndexed() : src.geometry.clone();
    geo.computeVertexNormals();
    const nFaces = geo.attributes.position.count / 3;
    this.paintFaces = faces && faces.length === nFaces ? faces : new Uint8Array(nFaces);
    this.paintColors = colors.map((c) => new THREE.Color(c));
    geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(nFaces * 9), 3));
    // face centres + normals for brush and fill
    const pos = geo.attributes.position.array as Float32Array;
    this.faceCenters = new Float32Array(nFaces * 3);
    this.faceNormals = new Float32Array(nFaces * 3);
    const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), n = new THREE.Vector3();
    for (let f = 0; f < nFaces; f++) {
      a.fromArray(pos, f * 9);
      b.fromArray(pos, f * 9 + 3);
      c.fromArray(pos, f * 9 + 6);
      this.faceCenters.set([(a.x + b.x + c.x) / 3, (a.y + b.y + c.y) / 3, (a.z + b.z + c.z) / 3], f * 3);
      n.subVectors(c, b).cross(a.clone().sub(b)).normalize();
      this.faceNormals.set([n.x, n.y, n.z], f * 3);
    }
    this.faceAdj = null;
    if (this.paintMesh) this.scene.remove(this.paintMesh);
    this.paintMesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0 }));
    this.scene.add(this.paintMesh);
    this.modelRoot.visible = false;
    this.refreshPaint();
    return nFaces;
  }

  endPaint() {
    if (this.paintMesh) {
      this.paintMesh.geometry.dispose();
      this.scene.remove(this.paintMesh);
    }
    this.paintMesh = null;
    this.paintFaces = null;
    this.faceCenters = null;
    this.faceNormals = null;
    this.faceAdj = null;
    this.modelRoot.visible = !this.assemblyShown();
  }

  setPaintColors(colors: string[]) {
    this.paintColors = colors.map((c) => new THREE.Color(c));
    this.refreshPaint();
  }

  paintedFaces(): Uint8Array | null {
    return this.paintFaces;
  }

  private refreshPaint(only?: number[]) {
    if (!this.paintMesh || !this.paintFaces) return;
    const col = this.paintMesh.geometry.attributes.color as THREE.BufferAttribute;
    const arr = col.array as Float32Array;
    const set = (f: number) => {
      const c = this.paintColors[this.paintFaces![f]] ?? this.paintColors[0] ?? new THREE.Color(0xd8d4cb);
      for (let k = 0; k < 3; k++) arr.set([c.r, c.g, c.b], f * 9 + k * 3);
    };
    if (only) only.forEach(set);
    else for (let f = 0; f < this.paintFaces.length; f++) set(f);
    col.needsUpdate = true;
  }

  /** Paint every face whose centre lies within radius of the point. Returns faces changed. */
  paintAt(p: THREE.Vector3, radius: number, slot: number): number {
    if (!this.faceCenters || !this.paintFaces) return 0;
    const r2 = radius * radius;
    const changed: number[] = [];
    const fc = this.faceCenters;
    for (let f = 0; f < this.paintFaces.length; f++) {
      const dx = fc[f * 3] - p.x, dy = fc[f * 3 + 1] - p.y, dz = fc[f * 3 + 2] - p.z;
      if (dx * dx + dy * dy + dz * dz <= r2 && this.paintFaces[f] !== slot) {
        this.paintFaces[f] = slot;
        changed.push(f);
      }
    }
    if (changed.length) this.refreshPaint(changed);
    return changed.length;
  }

  /** Paint all faces in a height band. */
  paintBand(zFrom: number, zTo: number, slot: number) {
    if (!this.faceCenters || !this.paintFaces) return;
    for (let f = 0; f < this.paintFaces.length; f++) {
      const z = this.faceCenters[f * 3 + 2];
      if (z >= zFrom && z <= zTo) this.paintFaces[f] = slot;
    }
    this.refreshPaint();
  }

  /** Flood-fill from the face under a point across smooth surface (stops at edges sharper than maxAngleDeg). */
  paintFill(p: THREE.Vector3, slot: number, maxAngleDeg = 30) {
    if (!this.faceCenters || !this.paintFaces || !this.paintMesh) return 0;
    if (!this.faceAdj) this.buildAdjacency();
    // nearest face to the clicked point
    let start = -1, best = Infinity;
    const fc = this.faceCenters;
    for (let f = 0; f < this.paintFaces.length; f++) {
      const d = (fc[f * 3] - p.x) ** 2 + (fc[f * 3 + 1] - p.y) ** 2 + (fc[f * 3 + 2] - p.z) ** 2;
      if (d < best) {
        best = d;
        start = f;
      }
    }
    if (start < 0) return 0;
    const cosMax = Math.cos(THREE.MathUtils.degToRad(maxAngleDeg));
    const fn = this.faceNormals!;
    const seen = new Uint8Array(this.paintFaces.length);
    const stack = [start];
    seen[start] = 1;
    let count = 0;
    while (stack.length) {
      const f = stack.pop()!;
      this.paintFaces[f] = slot;
      count++;
      for (let k = 0; k < 3; k++) {
        const g = this.faceAdj![f * 3 + k];
        if (g < 0 || seen[g]) continue;
        const dot = fn[f * 3] * fn[g * 3] + fn[f * 3 + 1] * fn[g * 3 + 1] + fn[f * 3 + 2] * fn[g * 3 + 2];
        if (dot >= cosMax) {
          seen[g] = 1;
          stack.push(g);
        }
      }
    }
    this.refreshPaint();
    return count;
  }

  private buildAdjacency() {
    const pos = this.paintMesh!.geometry.attributes.position.array as Float32Array;
    const nFaces = pos.length / 9;
    const key = (i: number) => `${pos[i].toFixed(4)},${pos[i + 1].toFixed(4)},${pos[i + 2].toFixed(4)}`;
    const vid = new Map<string, number>();
    const fv = new Int32Array(nFaces * 3);
    for (let f = 0; f < nFaces; f++)
      for (let k = 0; k < 3; k++) {
        const kk = key(f * 9 + k * 3);
        let id = vid.get(kk);
        if (id === undefined) vid.set(kk, (id = vid.size));
        fv[f * 3 + k] = id;
      }
    const edges = new Map<number, number>();
    this.faceAdj = new Int32Array(nFaces * 3).fill(-1);
    const nV = vid.size;
    for (let f = 0; f < nFaces; f++)
      for (let k = 0; k < 3; k++) {
        const a = fv[f * 3 + k], b = fv[f * 3 + ((k + 1) % 3)];
        const e = Math.min(a, b) * nV + Math.max(a, b);
        const other = edges.get(e);
        if (other === undefined) edges.set(e, f * 3 + k);
        else {
          const g = Math.floor(other / 3);
          this.faceAdj[f * 3 + k] = g;
          this.faceAdj[other] = f;
        }
      }
  }

  /** Raycast against the paint mesh (when painting) or the model. */
  pickAny(clientX: number, clientY: number) {
    if (!this.paintMesh) return this.pick(clientX, clientY);
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    this.ray.setFromCamera(ndc, this.camera);
    const hit = this.ray.intersectObject(this.paintMesh, false)[0];
    if (!hit || !hit.face) return null;
    return { point: hit.point.clone(), normal: hit.face.normal.clone() };
  }

  setControlsEnabled(on: boolean) {
    this.controls.enabled = on;
  }

  // ------------------------------------------------------------ product renders + turntable

  /** Clean product shots: no bed, soft studio light, optional colour; transparent background. */
  studioShots(views: string[], size = 1600, color?: string): string[] {
    const bedWas = this.bed.visible;
    const bg = this.renderer.getClearAlpha();
    this.bed.visible = false;
    const restoreMat = new Map<THREE.Mesh, THREE.Material | THREE.Material[]>();
    if (color && !this.paintMesh)
      for (const m of this.originalMaterials.keys()) {
        restoreMat.set(m, m.material);
        m.material = new THREE.MeshPhysicalMaterial({ color: new THREE.Color(color), roughness: 0.42, clearcoat: 0.25, clearcoatRoughness: 0.5 });
      }
    try {
      return this.snapshot(views, size, size, {});
    } finally {
      this.bed.visible = bedWas;
      this.renderer.setClearAlpha(bg);
      for (const [m, mat] of restoreMat) m.material = mat;
    }
  }

  /** Frames of a full 360° turn around the model (for an MP4/GIF). */
  turntableFrames(frames = 120, size = 720, color?: string): string[] {
    const bedWas = this.bed.visible;
    this.bed.visible = false;
    const restoreMat = new Map<THREE.Mesh, THREE.Material | THREE.Material[]>();
    if (color && !this.paintMesh)
      for (const m of this.originalMaterials.keys()) {
        restoreMat.set(m, m.material);
        m.material = new THREE.MeshPhysicalMaterial({ color: new THREE.Color(color), roughness: 0.42, clearcoat: 0.25 });
      }
    const out: string[] = [];
    try {
      this.withCapture(size, size, {}, () => {
        const box = this.modelBox.isEmpty() ? new THREE.Box3(new THREE.Vector3(-50, -50, 0), new THREE.Vector3(50, 50, 100)) : this.modelBox;
        const c = box.getCenter(new THREE.Vector3());
        const r = Math.max(box.getSize(new THREE.Vector3()).length() / 2, 20);
        const dist = (r / Math.sin(THREE.MathUtils.degToRad(this.camera.fov / 2))) * 1.05;
        this.camera.near = dist / 100;
        this.camera.far = dist * 20;
        this.camera.updateProjectionMatrix();
        const g = this.renderer.domElement.getContext('webgl2') ?? undefined;
        void g;
        for (let i = 0; i < frames; i++) {
          const t = (i / frames) * Math.PI * 2;
          this.camera.position.set(c.x + Math.sin(t) * dist * 0.85, c.y - Math.cos(t) * dist * 0.85, c.z + dist * 0.35);
          this.camera.lookAt(c);
          this.renderer.setClearColor(0xf4f3ef, 1);
          this.renderer.render(this.scene, this.camera);
          out.push(this.renderer.domElement.toDataURL('image/png'));
        }
        this.renderer.setClearColor(0x000000, 0);
      });
    } finally {
      this.bed.visible = bedWas;
      for (const [m, mat] of restoreMat) m.material = mat;
    }
    return out;
  }

  // ------------------------------------------------------------ sliced toolpaths (layer preview)

  private toolpaths: THREE.LineSegments | null = null;
  private clip = new THREE.Plane(new THREE.Vector3(0, 0, -1), 1e6);
  private toolpathZ: number[] = [];
  static readonly FEATURE_COLORS = [
    0xff7a2c, // outer wall
    0xf2c14e, // inner wall
    0x3d7bd9, // overhang wall
    0xa67fd1, // sparse infill
    0xc04f8f, // solid infill
    0xe3524f, // top
    0x3fa37a, // bottom
    0x66c2a5, // support
    0x2f8f76, // support interface
    0x4aa3df, // bridge
    0x9a968c, // other
  ];

  setToolpaths(data: Float32Array | null) {
    if (this.toolpaths) {
      this.toolpaths.geometry.dispose();
      this.scene.remove(this.toolpaths);
      this.toolpaths = null;
    }
    this.toolpathZ = [];
    if (!data || data.length < 6) return;
    const n = Math.floor(data.length / 6);
    const pos = new Float32Array(n * 6);
    const col = new Float32Array(n * 6);
    const c = new THREE.Color();
    const zs = new Set<number>();
    for (let i = 0; i < n; i++) {
      const o = i * 6;
      const z = data[o + 4];
      zs.add(Math.round(z * 100) / 100);
      pos.set([data[o], data[o + 1], z, data[o + 2], data[o + 3], z], i * 6);
      c.setHex(ForgeScene.FEATURE_COLORS[data[o + 5]] ?? 0x9a968c);
      col.set([c.r, c.g, c.b, c.r, c.g, c.b], i * 6);
    }
    this.toolpathZ = [...zs].sort((a, b) => a - b);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    const m = new THREE.LineBasicMaterial({ vertexColors: true, clippingPlanes: [this.clip] });
    this.toolpaths = new THREE.LineSegments(g, m);
    this.toolpaths.visible = this.mode === 'layers';
    this.scene.add(this.toolpaths);
    this.renderer.localClippingEnabled = true;
  }

  layerHeights(): number[] {
    return this.toolpathZ;
  }

  /** Show toolpaths up to (and including) this Z. */
  setLayerMax(z: number) {
    this.clip.constant = z + 0.001;
  }

  // ------------------------------------------------------------ protected surfaces

  private protectGroup = new THREE.Group();
  private protectAdded = false;

  setProtect(list: { point: [number, number, number]; radiusMm: number }[]) {
    if (!this.protectAdded) {
      this.scene.add(this.protectGroup);
      this.protectAdded = true;
    }
    this.protectGroup.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.isMesh) m.geometry.dispose();
    });
    this.protectGroup.clear();
    for (const r of list) {
      const s = new THREE.Mesh(
        new THREE.SphereGeometry(r.radiusMm, 32, 16),
        new THREE.MeshBasicMaterial({ color: 0x3d7bd9, transparent: true, opacity: 0.16, depthWrite: false }),
      );
      s.position.set(...r.point);
      const ring = new THREE.Mesh(
        new THREE.SphereGeometry(r.radiusMm, 24, 12),
        new THREE.MeshBasicMaterial({ color: 0x3d7bd9, wireframe: true, transparent: true, opacity: 0.35 }),
      );
      ring.position.set(...r.point);
      this.protectGroup.add(s, ring);
    }
  }

  // ------------------------------------------------------------ cut planes + assembly

  private cutGroup = new THREE.Group();
  private assemblyRoot = new THREE.Group();
  private assemblyParts: { obj: THREE.Mesh; explode: THREE.Vector3 }[] = [];
  private assemblyAdded = false;

  private ensureGroups() {
    if (this.assemblyAdded) return;
    this.scene.add(this.cutGroup, this.assemblyRoot);
    this.assemblyAdded = true;
  }

  /** Semi-transparent preview planes for planned cuts (highlighted index gets the accent colour). */
  setCutPlanes(planes: { origin: [number, number, number]; normal: [number, number, number] }[], highlight = -1) {
    this.ensureGroups();
    this.cutGroup.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.isMesh) m.geometry.dispose();
    });
    this.cutGroup.clear();
    const box = this.modelBox.isEmpty() ? new THREE.Box3(new THREE.Vector3(-50, -50, 0), new THREE.Vector3(50, 50, 100)) : this.modelBox;
    const size = box.getSize(new THREE.Vector3()).length() * 0.75;
    planes.forEach((pl, i) => {
      const geo = new THREE.PlaneGeometry(size, size);
      const color = i === highlight ? 0xff6b2c : 0xff9a5c;
      const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color, transparent: true, opacity: i === highlight ? 0.32 : 0.2, side: THREE.DoubleSide, depthWrite: false }));
      const edge = new THREE.LineSegments(new THREE.EdgesGeometry(geo), new THREE.LineBasicMaterial({ color }));
      const g = new THREE.Group();
      g.add(mesh, edge);
      g.position.set(...pl.origin);
      g.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), new THREE.Vector3(...pl.normal).normalize());
      this.cutGroup.add(g);
    });
  }

  private static PART_COLORS = [0xd8d4cb, 0xf0b27a, 0x9cc3e6, 0xb8d8a0, 0xe6a5c8, 0xc9b5f0, 0xf3dc8a, 0x9fd8d2];

  /** Show an assembly (assembled-position STL parts) instead of the model; explode 0…1. */
  async showAssembly(parts: { url: string; explode: [number, number, number] }[] | null, explode = 0) {
    this.ensureGroups();
    this.assemblyRoot.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.isMesh) m.geometry.dispose();
    });
    this.assemblyRoot.clear();
    this.assemblyParts = [];
    if (!parts) {
      this.modelRoot.visible = true;
      return;
    }
    const { STLLoader } = await import('three/examples/jsm/loaders/STLLoader.js');
    const loader = new STLLoader();
    const geos = await Promise.all(parts.map((p) => loader.loadAsync(p.url)));
    geos.forEach((geo, i) => {
      geo.computeVertexNormals();
      const mesh = new THREE.Mesh(
        geo,
        new THREE.MeshStandardMaterial({ color: ForgeScene.PART_COLORS[i % ForgeScene.PART_COLORS.length], roughness: 0.6, metalness: 0.02 }),
      );
      this.assemblyRoot.add(mesh);
      this.assemblyParts.push({ obj: mesh, explode: new THREE.Vector3(...parts[i].explode) });
    });
    this.modelRoot.visible = false;
    this.setExplode(explode);
  }

  setExplode(k: number) {
    for (const p of this.assemblyParts) p.obj.position.copy(p.explode).multiplyScalar(k * 2);
    // never push parts below the build plate (they'd be hidden under it): lift the whole group
    this.assemblyRoot.position.set(0, 0, 0);
    this.assemblyRoot.updateMatrixWorld(true);
    const b = new THREE.Box3().setFromObject(this.assemblyRoot);
    if (!b.isEmpty() && b.min.z < 0) this.assemblyRoot.position.z = -b.min.z;
  }

  assemblyShown() {
    return this.assemblyParts.length > 0;
  }

  // ------------------------------------------------------------ ruler (measure between two picked points)

  private ruler = new THREE.Group();
  private rulerAdded = false;

  /** Draw the ruler: dots at the picked points and a line between them (always on top). */
  setMeasure(points: [number, number, number][]) {
    if (!this.rulerAdded) {
      this.scene.add(this.ruler);
      this.rulerAdded = true;
    }
    this.ruler.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.geometry) m.geometry.dispose();
      if (m.material) (m.material as THREE.Material).dispose();
    });
    this.ruler.clear();
    if (!points.length) return;
    const size = this.modelRoot.children.length ? new THREE.Box3().setFromObject(this.modelRoot).getSize(new THREE.Vector3()).length() : 100;
    const r = Math.max(0.4, size * 0.006);
    const mat = () => new THREE.MeshBasicMaterial({ color: 0xff5a36, depthTest: false, transparent: true });
    for (const p of points) {
      const dot = new THREE.Mesh(new THREE.SphereGeometry(r, 16, 12), mat());
      dot.position.set(...p);
      dot.renderOrder = 999;
      this.ruler.add(dot);
    }
    if (points.length === 2) {
      const geo = new THREE.BufferGeometry().setFromPoints(points.map((p) => new THREE.Vector3(...p)));
      const line = new THREE.Line(geo, new THREE.LineBasicMaterial({ color: 0xff5a36, depthTest: false, transparent: true }));
      line.renderOrder = 999;
      this.ruler.add(line);
    }
  }

  // ------------------------------------------------------------ pin markers (for images the AI sees)

  private pins = new THREE.Group();
  private pinsAdded = false;

  /** 3D pin markers (lime dot + number) drawn only into AI snapshots; the live view uses HTML pins. */
  setPins(list: { n: number; point: [number, number, number]; normal: [number, number, number] }[]) {
    if (!this.pinsAdded) {
      this.pins.visible = false;
      this.scene.add(this.pins);
      this.pinsAdded = true;
    }
    this.pins.traverse((o) => {
      const s = o as THREE.Sprite;
      if (s.isSprite) {
        s.material.map?.dispose();
        s.material.dispose();
      }
    });
    this.pins.clear();
    for (const c of list) this.pins.add(this.makePin(c.n, c.point, c.normal));
  }

  /** A hollow ring exactly on the spot (so the surface stays visible) plus a numbered badge up-right of it. */
  private makePin(n: number, point: [number, number, number], normal: [number, number, number]) {
    const group = new THREE.Group();
    // lift slightly off the surface so it never hides inside the mesh
    const p = new THREE.Vector3(...point).addScaledVector(new THREE.Vector3(...normal).normalize(), 0.3);
    const sprite = (draw: (g: CanvasRenderingContext2D) => void, scale: number, center: [number, number]) => {
      const cv = document.createElement('canvas');
      cv.width = cv.height = 128;
      draw(cv.getContext('2d')!);
      const mat = new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(cv), depthTest: false, depthWrite: false, sizeAttenuation: false });
      const s = new THREE.Sprite(mat);
      s.scale.set(scale, scale, 1);
      s.center.set(...center);
      s.position.copy(p);
      s.renderOrder = 999;
      return s;
    };
    // ring: dark outline + lime band + dark inner outline, transparent middle
    group.add(
      sprite(
        (g) => {
          for (const [r, w, c] of [
            [52, 14, '#1b1a18'],
            [52, 9, '#c8f03c'],
          ] as const) {
            g.strokeStyle = c;
            g.lineWidth = w;
            g.beginPath();
            g.arc(64, 64, r, 0, Math.PI * 2);
            g.stroke();
          }
          g.fillStyle = '#1b1a18';
          g.beginPath();
          g.arc(64, 64, 5, 0, Math.PI * 2);
          g.fill();
        },
        0.026,
        [0.5, 0.5],
      ),
    );
    // numbered badge, anchored by its bottom-left corner just outside the ring
    group.add(
      sprite(
        (g) => {
          g.fillStyle = '#c8f03c';
          g.strokeStyle = '#1b1a18';
          g.lineWidth = 6;
          g.beginPath();
          g.roundRect(8, 8, 112, 112, 30);
          g.fill();
          g.stroke();
          g.fillStyle = '#1b1a18';
          g.font = 'bold 70px -apple-system, Helvetica, sans-serif';
          g.textAlign = 'center';
          g.textBaseline = 'middle';
          g.fillText(String(n), 64, 68);
        },
        0.026,
        [-0.35, -0.35],
      ),
    );
    return group;
  }

  private withCapture<T>(width: number, height: number, opts: { supports?: boolean; pins?: boolean }, fn: () => T): T {
    const saved = {
      pos: this.camera.position.clone(),
      target: this.controls.target.clone(),
      aspect: this.camera.aspect,
      near: this.camera.near,
      far: this.camera.far,
    };
    const prevSize = this.renderer.getSize(new THREE.Vector2());
    const prevRatio = this.renderer.getPixelRatio();
    const supportsWas = this.supports?.visible;
    const finsWas = this.fins?.visible;
    if (this.supports) this.supports.visible = !!opts.supports;
    if (this.fins) this.fins.visible = !!opts.supports;
    this.pins.visible = !!opts.pins;
    this.renderer.setPixelRatio(1);
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    try {
      return fn();
    } finally {
      this.pins.visible = false;
      this.renderer.setPixelRatio(prevRatio);
      this.renderer.setSize(prevSize.x, prevSize.y, false);
      this.camera.aspect = saved.aspect;
      this.camera.position.copy(saved.pos);
      this.controls.target.copy(saved.target);
      this.camera.near = saved.near;
      this.camera.far = saved.far;
      this.camera.updateProjectionMatrix();
      this.controls.update();
      if (this.supports && supportsWas !== undefined) this.supports.visible = supportsWas;
      if (this.fins && finsWas !== undefined) this.fins.visible = finsWas;
    }
  }

  /** Render the model from preset views to PNG data URLs without disturbing the user's camera. */
  snapshot(views: string[], width = 1024, height = 768, opts: { supports?: boolean; pins?: boolean } = {}): string[] {
    return this.withCapture(width, height, opts, () =>
      views.map((v) => {
        this.fit(v);
        this.renderer.render(this.scene, this.camera);
        return this.renderer.domElement.toDataURL('image/png');
      }),
    );
  }

  /**
   * The user's own view at the moment of pinning, cropped around the pin (pins shown).
   * Uses the live camera, so it shows exactly the angle the user was looking from.
   */
  captureUserView(point: [number, number, number], size = 640): string {
    const w = this.host.clientWidth || 1;
    const h = this.host.clientHeight || 1;
    const scale = 2; // render the full view at 2x so the crop stays sharp
    const full = this.withCapture(w * scale, h * scale, { pins: true }, () => {
      this.renderer.render(this.scene, this.camera); // live camera, unchanged
      const pr = new THREE.Vector3(...point).project(this.camera);
      const cv = document.createElement('canvas');
      cv.width = cv.height = size;
      const g = cv.getContext('2d')!;
      const side = Math.min(size * 1.6, w * scale, h * scale); // source square, ~1.6x zoom-out around the pin
      const cx = ((pr.x + 1) / 2) * w * scale;
      const cy = ((1 - pr.y) / 2) * h * scale;
      const sx = Math.max(0, Math.min(w * scale - side, cx - side / 2));
      const sy = Math.max(0, Math.min(h * scale - side, cy - side / 2));
      g.fillStyle = getComputedStyle(document.body).backgroundColor || '#f4f3ef';
      g.fillRect(0, 0, size, size);
      g.drawImage(this.renderer.domElement, sx, sy, side, side, 0, 0, size, size);
      return cv.toDataURL('image/png');
    });
    return full;
  }

  /** A straight-on close-up of the pinned spot: camera along the surface normal, pin centred. */
  captureCloseUp(point: [number, number, number], normal: [number, number, number], size = 640): string {
    const p = new THREE.Vector3(...point);
    const nrm = new THREE.Vector3(...normal).normalize();
    // close enough to read detail, far enough to show what part of the model it is
    const modelR = this.modelBox.isEmpty() ? 60 : this.modelBox.getSize(new THREE.Vector3()).length() / 2;
    const dist = THREE.MathUtils.clamp(modelR * 0.55, 25, 160);
    // tilt slightly downward-looking so the view is natural rather than perfectly flat-on
    const dir = nrm.clone().add(new THREE.Vector3(0, 0, 0.25)).normalize();
    // a spot facing straight up or down would make the camera look along its own "up" axis
    if (Math.abs(dir.z) > 0.95) dir.add(new THREE.Vector3(0, -0.45, 0)).normalize();
    return this.withCapture(size, size, { pins: true }, () => {
      this.camera.position.copy(p).addScaledVector(dir, dist);
      this.controls.target.copy(p);
      this.camera.near = Math.max(0.1, dist / 100);
      this.camera.far = dist * 50;
      this.camera.lookAt(p);
      this.camera.updateProjectionMatrix();
      this.renderer.render(this.scene, this.camera);
      return this.renderer.domElement.toDataURL('image/png');
    });
  }
}
