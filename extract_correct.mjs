import { writeFileSync, mkdirSync } from 'fs';
import { resolve, join } from 'path';
import { parseArgs } from 'util';

const USAGE = `Usage: node extract_correct.mjs -i <heroforge link> [-o <folder>]

  -i, --input   HeroForge link, e.g. https://www.heroforge.com/load_config%3D535942285/
  -o, --output  folder for the STL (default: current directory)
  -h, --help    show this help`;

let args;
try {
  ({ values: args } = parseArgs({
    options: {
      input: { type: 'string', short: 'i' },
      output: { type: 'string', short: 'o' },
      help: { type: 'boolean', short: 'h' },
    },
  }));
} catch (e) {
  console.error(e.message + '\n\n' + USAGE);
  process.exit(1);
}
if (args.help) { console.log(USAGE); process.exit(0); }
if (!args.input) { console.error('Missing -i <link>\n\n' + USAGE); process.exit(1); }

const idMatch = args.input.match(/load_config(?:%3D|=)(\d+)/i);
if (!idMatch) {
  console.error(`Can't find a model ID (load_config=<number>) in: ${args.input}`);
  process.exit(1);
}
const configId = idMatch[1];
const outDir = resolve(args.output ?? process.cwd());
const outFile = join(outDir, `heroforge_${configId}.stl`);

const { chromium } = await import('playwright');
const browser = await chromium.launch({ headless: false });
const page = await browser.newPage();
page.on('console', msg => {
  const t = msg.text();
  if (/^(RK|SK|CK|HF|UI|MU|EX|CT|AC|CY|CKVN|LD|I18N|HFUIVN|ReactVN)/.test(t)) return;
  if (t.startsWith('No upgrade') || t.startsWith('Setting missing') || t.startsWith('Failed')) return;
  console.log('[PAGE]', t);
});

await page.setExtraHTTPHeaders({ 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36' });
await page.setViewportSize({ width: 1280, height: 800 });

await page.goto(`https://www.heroforge.com/load_config%3D${configId}/`, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(e => {});
await page.waitForSelector('canvas', { timeout: 30000 }).catch(() => {});
await page.waitForTimeout(16000);

console.log('Page loaded, running extraction...');

const stlBase64 = await page.evaluate(() => {
  // ---- Helpers ----
  const modPositive = (n, m) => ((n % m) + m) % m;
  const decodeWeight = w => Math.abs(modPositive(w + 1, 2) - 1);

  const isIdentityMatrix = (m) => {
    if (!m) return true;
    const e = m.elements;
    const eps = 0.0001;
    return Math.abs(e[0]-1)<eps && Math.abs(e[5]-1)<eps && Math.abs(e[10]-1)<eps && Math.abs(e[15]-1)<eps
        && Math.abs(e[1])<eps && Math.abs(e[2])<eps && Math.abs(e[3])<eps
        && Math.abs(e[4])<eps && Math.abs(e[6])<eps && Math.abs(e[7])<eps
        && Math.abs(e[8])<eps && Math.abs(e[9])<eps && Math.abs(e[11])<eps
        && Math.abs(e[12])<eps && Math.abs(e[13])<eps && Math.abs(e[14])<eps;
  };

  const getBoneMatrix = (skeleton, boneIndex) => {
    const tempMatrix = new RK.Matrix4();
    if (!skeleton.bones || boneIndex < 0 || boneIndex >= skeleton.bones.length) return tempMatrix;
    const bone = skeleton.bones[boneIndex];
    const boneInverse = skeleton.boneInverses?.[boneIndex];
    if (bone && boneInverse) {
      const boneWorld = bone.matrixWorld || (bone.getMatrixWorld?.());
      if (boneWorld) {
        tempMatrix.copy(boneWorld);
        tempMatrix.multiply(boneInverse);
        return tempMatrix;
      }
    }
    return tempMatrix;
  };

  const skinVertex = (mesh, i, x, y, z) => {
    const geo = mesh.geometry;
    const sk = mesh.skeleton;
    const pos = new RK.Vec3(x, y, z);

    const skinAttrs = [0,1,2,3].map(n => geo.attributes[`skin${n}`]).filter(Boolean);
    if (!skinAttrs.length || !sk) { pos.applyMatrix4(mesh.matrixWorld); return pos; }

    const bindIsIdentity = isIdentityMatrix(mesh.bindMatrix);
    const skinVert = pos.clone();
    if (!bindIsIdentity && mesh.bindMatrix) skinVert.applyMatrix4(mesh.bindMatrix);

    const skinned = new RK.Vec3(0, 0, 0);
    let skinSum = 0;

    for (const attr of skinAttrs) {
      const bi0 = Math.floor(attr.getX(i)), w0 = decodeWeight(attr.getY(i));
      const bi1 = Math.floor(attr.getZ(i)), w1 = decodeWeight(attr.getW(i));
      if (w0 > 0.0001) {
        const t = skinVert.clone(); t.applyMatrix4(getBoneMatrix(sk, bi0));
        skinned.addScaledVector(t, w0); skinSum += w0;
      }
      if (w1 > 0.0001) {
        const t = skinVert.clone(); t.applyMatrix4(getBoneMatrix(sk, bi1));
        skinned.addScaledVector(t, w1); skinSum += w1;
      }
    }

    if (skinSum > 0.0001) skinned.divideScalar(skinSum);
    else skinned.copy(skinVert);

    if (!bindIsIdentity && mesh.bindMatrixInverse) skinned.applyMatrix4(mesh.bindMatrixInverse);
    return skinned;
  };

  // ---- Mesh collection via CK.activeDisplay.meshes ----
  CK.scene.updateMatrixWorld(true);

  const charMeshes = [], baseMeshes = [];

  const shouldInclude = (mesh, slot) => {
    if (!mesh?.geometry || !mesh.visible) return false;
    if (slot?.startsWith('_')) return false;
    if (mesh.name === 'facePads' || mesh.name === '_debugPass') return false;
    const pos = mesh.geometry.attributes.position;
    if (!pos || pos.count < 3) return false;
    if (/PlaneBuffer|PlaneGeometry/.test(mesh.geometry.type)) return false;
    const n = (mesh.name||'').toLowerCase();
    if (/ground|floor|plane|shadow|reflector/.test(n)) return false;
    return true;
  };

  const isBase = (slot, name) => {
    const s = (slot||'').toLowerCase(), n = (name||'').toLowerCase();
    return s.startsWith('base') || n.startsWith('base') || s.includes('pedestal') || n.includes('pedestal');
  };

  const collectRec = (obj, slot) => {
    if (!obj) return;
    if ((obj.isMesh || obj.isSkinnedMesh) && shouldInclude(obj, slot)) {
      if (isBase(slot, obj.name)) baseMeshes.push(obj);
      else charMeshes.push(obj);
    }
    for (const child of obj.children || []) {
      if (child.name !== 'facePads' && child.name !== '_debugPass') collectRec(child, slot);
    }
  };

  const display = CK.activeDisplay;
  if (!display?.meshes) return { error: 'no activeDisplay.meshes' };

  for (const [slot, mesh] of Object.entries(display.meshes)) {
    if (!mesh || slot.startsWith('_')) continue;
    collectRec(mesh, slot);
  }

  console.log(`char=${charMeshes.length} base=${baseMeshes.length}`);

  // ---- Extract geometry ----
  const extractMesh = (mesh) => {
    mesh.updateMatrixWorld?.(true);
    if (mesh.skeleton) {
      for (const bone of mesh.skeleton.bones || []) bone?.updateMatrixWorld?.(true);
      mesh.skeleton.update?.();
    }

    const geo = mesh.geometry;
    const posAttr = geo.attributes.position;
    const count = posAttr.count;
    const isSkinned = mesh.isSkinnedMesh && mesh.skeleton && geo.attributes.skin0;
    const morphInfluences = mesh.morphTargetInfluences || [];
    const morphPos = geo.morphAttributes?.position || [];

    const positions = [];
    for (let i = 0; i < count; i++) {
      let x = posAttr.getX(i), y = posAttr.getY(i), z = posAttr.getZ(i);
      // Apply morph targets
      for (let m = 0; m < morphPos.length; m++) {
        const inf = morphInfluences[m] || 0;
        if (inf > 0.0001) { x += morphPos[m].getX(i)*inf; y += morphPos[m].getY(i)*inf; z += morphPos[m].getZ(i)*inf; }
      }
      const v = isSkinned ? skinVertex(mesh, i, x, y, z) : (() => { const p = new RK.Vec3(x,y,z); p.applyMatrix4(mesh.matrixWorld); return p; })();
      positions.push(v.x, v.y, v.z);
    }
    return { positions, indices: geo.index?.array || null };
  };

  // ---- Build triangles ----
  const SCALE = 10;
  const tris = [];

  for (const mesh of [...charMeshes, ...baseMeshes]) {
    try {
      const { positions, indices } = extractMesh(mesh);
      const getV = idx => ({ x: positions[idx*3], y: positions[idx*3+1], z: positions[idx*3+2] });
      const addTri = (i0,i1,i2) => {
        const v1=getV(i0), v2=getV(i1), v3=getV(i2);
        if ([v1,v2,v3].some(v => Math.abs(v.x)>100||Math.abs(v.y)>100||Math.abs(v.z)>100)) return;
        tris.push({v1,v2,v3});
      };
      if (indices) { for (let i=0;i<indices.length;i+=3) addTri(indices[i],indices[i+1],indices[i+2]); }
      else { const n=positions.length/3; for (let i=0;i<n;i+=3) addTri(i,i+1,i+2); }
    } catch(e) { console.log('mesh error:', mesh.name, e.message); }
  }

  console.log(`tris=${tris.length}`);

  // ---- Coordinate transform: Y-up (Three.js) → Z-up (STL) ----
  for (const tri of tris) {
    for (const v of [tri.v1, tri.v2, tri.v3]) {
      const oldY = v.y, oldZ = v.z;
      v.y = -oldZ * SCALE;
      v.z = oldY * SCALE;
      v.x = v.x * SCALE;
    }
  }
  // Move to ground
  let minZ = Infinity;
  for (const {v1,v2,v3} of tris) for (const v of [v1,v2,v3]) minZ = Math.min(minZ, v.z);
  for (const {v1,v2,v3} of tris) for (const v of [v1,v2,v3]) v.z += -minZ + 2.5;

  // ---- Build binary STL ----
  const buf = new ArrayBuffer(84 + tris.length * 50);
  const dv = new DataView(buf);
  dv.setUint32(80, tris.length, true);
  let off = 84;
  for (const {v1,v2,v3} of tris) {
    const ax=v2.x-v1.x, ay=v2.y-v1.y, az=v2.z-v1.z;
    const bx=v3.x-v1.x, by=v3.y-v1.y, bz=v3.z-v1.z;
    let nx=ay*bz-az*by, ny=az*bx-ax*bz, nz=ax*by-ay*bx;
    const l=Math.sqrt(nx*nx+ny*ny+nz*nz)||1; nx/=l; ny/=l; nz/=l;
    dv.setFloat32(off,nx,true); dv.setFloat32(off+4,ny,true); dv.setFloat32(off+8,nz,true);
    dv.setFloat32(off+12,v1.x,true); dv.setFloat32(off+16,v1.y,true); dv.setFloat32(off+20,v1.z,true);
    dv.setFloat32(off+24,v2.x,true); dv.setFloat32(off+28,v2.y,true); dv.setFloat32(off+32,v2.z,true);
    dv.setFloat32(off+36,v3.x,true); dv.setFloat32(off+40,v3.y,true); dv.setFloat32(off+44,v3.z,true);
    dv.setUint16(off+48,0,true); off+=50;
  }

  // Return as base64
  const bytes = new Uint8Array(buf);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
});

if (typeof stlBase64 === 'object' && stlBase64.error) {
  console.error('Error:', stlBase64.error);
  process.exitCode = 1;
} else {
  const buf = Buffer.from(stlBase64, 'base64');
  mkdirSync(outDir, { recursive: true });
  writeFileSync(outFile, buf);
  console.log(`\nSaved ${outFile} — ${(buf.length/1024/1024).toFixed(1)} MB`);

  // Quick bbox check
  let minX=1e9,maxX=-1e9,minY=1e9,maxY=-1e9,minZ=1e9,maxZ=-1e9;
  const n = buf.readUInt32LE(80);
  console.log(`Triangles: ${n}`);
  for (let i=0;i<n;i++) {
    const o=84+i*50;
    for (let v=0;v<3;v++) {
      const x=buf.readFloatLE(o+12+v*12), y=buf.readFloatLE(o+16+v*12), z=buf.readFloatLE(o+20+v*12);
      minX=Math.min(minX,x);maxX=Math.max(maxX,x);
      minY=Math.min(minY,y);maxY=Math.max(maxY,y);
      minZ=Math.min(minZ,z);maxZ=Math.max(maxZ,z);
    }
  }
  console.log(`X: ${minX.toFixed(1)} .. ${maxX.toFixed(1)} (${(maxX-minX).toFixed(1)})`);
  console.log(`Y: ${minY.toFixed(1)} .. ${maxY.toFixed(1)} (${(maxY-minY).toFixed(1)})`);
  console.log(`Z: ${minZ.toFixed(1)} .. ${maxZ.toFixed(1)} (${(maxZ-minZ).toFixed(1)})`);
}

await browser.close();
