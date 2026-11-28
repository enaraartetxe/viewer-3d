// Comprimir un glTF / GLB: geometría con Draco y texturas con WebP, con
// glTF-Transform. Sale siempre un GLB. Lo leen three.js, Babylon,
// model-viewer y Blender.
//
// Pensado para la mejor calidad posible, no para el menor tamaño:
// - No se simplifica nada: mismas caras, nodos, materiales y animaciones.
// - Draco con cuantización alta (posiciones a 14 bits, normales a 10, UV a 14).
// - Texturas de color en WebP con pérdida a calidad 95 (42 dB de PSNR medido
//   en una de 2048; a 90, 39 dB). Los demás mapas (normales, rugosidad, metal,
//   oclusión…), en WebP sin pérdida: con pérdida, WebP submuestrea el color y
//   mezcla sus canales (34 dB en metal/rugosidad, suba lo que suba la
//   calidad). Una textura que no baja de peso, o que es PNG de 16 bits, se
//   queda como estaba.
//
// Se carga solo al pulsar «Comprimir» (main.js). glTF-Transform llega por el
// mapa de importación de index.html; main.js da los módulos de Draco y
// Meshopt y quien codifica las texturas (trabajador-texturas.js, en otro hilo).

import { WebIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS, KHRDracoMeshCompression, EXTTextureWebP, EXTMeshoptCompression } from '@gltf-transform/extensions';

export const DRACO = {
  method: KHRDracoMeshCompression.EncoderMethod.EDGEBREAKER,
  encodeSpeed: 3,
  decodeSpeed: 5,
  quantizationBits: { POSITION: 14, NORMAL: 10, COLOR: 8, TEX_COORD: 14, GENERIC: 12 },
  quantizationVolume: 'mesh',
};

// method 4: el 6 tarda unas diez veces más (27 s frente a 2,3 s en una de
// 2048) y solo ahorra un 6 %
const WEBP_COLOR = { quality: 95, method: 4, use_sharp_yuv: 1 };
const WEBP_SIN_PERDIDA = { lossless: 1, quality: 75, method: 4, exact: 1 };

const RANURAS_COLOR = new Set(['baseColorTexture', 'emissiveTexture', 'sheenColorTexture',
  'specularColorTexture', 'diffuseTexture', 'specularGlossinessTexture']);

// Primera estimación de lo que tarda una textura, en segundos por píxel (por
// 4 si va sin pérdida). Medido en Chrome: 1,1 µs. Después se corrige con lo
// que van tardando de verdad.
const RITMO_TEXTURAS = 1.1e-6;
const RITMO_DRACO = 2.5e-6; // segundos por triángulo, a ojo

/**
 * @param origen { glb: Uint8Array } o { json: objeto glTF, recursos: { uri: Uint8Array } }
 * @param dependencias { 'draco3d.encoder', 'draco3d.decoder', 'meshopt.decoder' }
 * @param codificarTextura (bytes, png, opciones WebP) => Promise<Uint8Array>
 * @param avance ({ desde, hasta, segundos, paso, detalle }) => Promise: el paso
 *   que empieza, de qué fracción a cuál (0–1) y cuánto se calcula que tardará
 * @returns { glb: Uint8Array, texturas: número convertidas, mallas: número comprimidas }
 */
export async function comprimir(origen, { dependencias, codificarTextura, avance = async () => {} }) {
  await avance({ desde: 0, hasta: 0.05, segundos: 1, paso: 'leer' });
  const io = new WebIO().registerExtensions(ALL_EXTENSIONS).registerDependencies(dependencias);

  // Lo que glTF-Transform no conoce se perdería al reescribir: mejor no seguir
  const json = origen.json ?? (await io.binaryToJSON(origen.glb)).json;
  const conocidas = new Set(ALL_EXTENSIONS.map((e) => e.EXTENSION_NAME));
  const desconocidas = (json.extensionsUsed || []).filter((n) => !conocidas.has(n));
  if (desconocidas.length) throw new ErrorCompresion('extensiones', desconocidas.join(', '));

  const doc = origen.glb ? await io.readBinary(origen.glb) : await io.readJSON({ json, resources: origen.recursos });
  const raiz = doc.getRoot();
  const extension = (Clase) => raiz.listExtensionsUsed().find((e) => e.extensionName === Clase.EXTENSION_NAME)
    ?? doc.createExtension(Clase);
  // La geometría ya viene descomprimida; se vuelve a comprimir con Draco
  raiz.listExtensionsUsed().find((e) => e.extensionName === EXTMeshoptCompression.EXTENSION_NAME)?.dispose();

  // Texturas: el avance se reparte según lo que cuesta cada una, sus píxeles
  // por 4 si va sin pérdida (medido: unas 4 veces más lenta que la de color)
  const texturas = raiz.listTextures().filter((t) => ['image/png', 'image/jpeg'].includes(t.getMimeType()))
    .map((textura) => {
      const tipo = tipoDeTextura(doc, textura);
      const [ancho, alto] = textura.getSize() ?? [1, 1];
      const sinPerdida = tipo !== 'color' && textura.getMimeType() === 'image/png';
      return { textura, tipo, coste: ancho * alto * (sinPerdida ? 4 : 1) };
    });
  const costeTotal = texturas.reduce((s, x) => s + x.coste, 0) || 1;
  let hecho = 0, convertidas = 0, ritmo = RITMO_TEXTURAS, segundos = 0;
  for (const [i, { textura, tipo, coste }] of texturas.entries()) {
    await avance({
      desde: 0.05 + 0.7 * hecho / costeTotal, hasta: 0.05 + 0.7 * (hecho + coste) / costeTotal,
      segundos: coste * ritmo, paso: 'texturas', detalle: [i + 1, texturas.length],
    });
    const inicio = performance.now();
    const webp = await aWebP(textura, tipo, codificarTextura);
    hecho += coste;
    segundos += (performance.now() - inicio) / 1000;
    ritmo = segundos / hecho;
    if (!webp) continue;
    textura.setImage(webp).setMimeType('image/webp');
    const uri = textura.getURI();
    if (uri) textura.setURI(uri.replace(/\.(png|jpe?g)$/i, '') + '.webp');
    convertidas++;
  }
  if (convertidas) extension(EXTTextureWebP).setRequired(true);

  // Geometría: Draco pide índices; a las mallas de triángulos sin ellos se les
  // ponen los triviales (no cambia nada). Un GLB lleva un solo búfer.
  let mallas = 0, triangulos = 0;
  for (const malla of raiz.listMeshes()) {
    for (const prim of malla.listPrimitives()) {
      if (prim.getMode() !== 4) continue;
      triangulos += (prim.getIndices() ?? prim.getAttribute('POSITION'))?.getCount() / 3 || 0;
      if (!prim.getIndices()) {
        const n = prim.getAttribute('POSITION')?.getCount() ?? 0;
        if (!n) continue;
        const indices = n > 65535 ? new Uint32Array(n) : new Uint16Array(n);
        for (let k = 0; k < n; k++) indices[k] = k;
        prim.setIndices(doc.createAccessor().setType('SCALAR').setArray(indices));
      }
      mallas++;
    }
  }
  const buferes = raiz.listBuffers();
  if (raiz.listAccessors().length) {
    const bufer = buferes[0] ?? doc.createBuffer();
    for (const a of raiz.listAccessors()) a.setBuffer(bufer);
    for (const b of buferes.slice(1)) b.dispose();
    bufer.setURI('');
  }

  if (mallas) extension(KHRDracoMeshCompression).setRequired(true).setEncoderOptions(DRACO);
  await avance({ desde: 0.75, hasta: 1, segundos: triangulos * RITMO_DRACO, paso: 'geometria' });
  const glb = await io.writeBinary(doc);
  await avance({ desde: 1, hasta: 1, segundos: 0, paso: 'listo' });
  return { glb, texturas: convertidas, mallas };
}

export class ErrorCompresion extends Error {
  constructor(clave, detalle) { super(clave); this.clave = clave; this.detalle = detalle; }
}

function tipoDeTextura(doc, textura) {
  // La raíz también la enlaza (como «textures»): solo cuentan los materiales
  const ranuras = doc.getGraph().listParentEdges(textura)
    .filter((e) => e.getParent() !== doc.getRoot()).map((e) => e.getName());
  return ranuras.length && ranuras.every((r) => RANURAS_COLOR.has(r)) ? 'color' : 'datos';
}

// Devuelve los bytes WebP, o null si es mejor dejarla como está
async function aWebP(textura, tipo, codificarTextura) {
  const original = textura.getImage();
  const png = textura.getMimeType() === 'image/png';
  // PNG de 16 bits por canal (algún mapa de normales o de altura): WebP es de 8
  if (png && original[24] === 16) return null;
  // De un JPEG, «sin pérdida» solo copiaría sus artefactos, y pesando más
  const opciones = tipo === 'color' || !png ? WEBP_COLOR : WEBP_SIN_PERDIDA;
  let webp;
  try {
    webp = await codificarTextura(original.slice(), png, opciones);
  } catch (error) {
    if (error?.grave) throw error; // no se ha podido cargar el códec: no es esta textura
    console.warn('No se ha podido convertir una textura; se deja como está', error);
    return null;
  }
  return webp.byteLength < original.byteLength ? webp : null;
}
