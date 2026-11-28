// Texturas a WebP en un hilo aparte, para que la página (y su barra de
// progreso) no se quede parada mientras se codifican: una de 2048 sin pérdida
// puede tardar decenas de segundos en el navegador.
//
// Los mapas de importación no llegan a los workers: main.js manda las rutas
// ya resueltas de jSquash y se cargan sus códecs directamente (ninguno importa
// nada por nombre).
//
// Mensaje: { id, rutas, bytes, png, opciones } → { id, webp } o { id, error, grave }
// («grave»: no se han podido cargar los códecs; si no, falla solo esa textura)

let codecs = null;

async function cargar(rutas) {
  const { simd } = await import(rutas.deteccion);
  const conSimd = await simd();
  const [codificador, opcionesWebP, png, jpeg] = await Promise.all([
    import(rutas.webp + (conSimd ? 'codec/enc/webp_enc_simd.js' : 'codec/enc/webp_enc.js')),
    import(rutas.webp + 'meta.js'),
    import(rutas.png + 'codec/pkg/squoosh_png.js'),
    import(rutas.jpeg + 'codec/dec/mozjpeg_dec.js'),
  ]);
  await png.default();
  const [webp, decJPEG] = await Promise.all([
    codificador.default({ noInitialRun: true }),
    jpeg.default({ noInitialRun: true }),
  ]);
  return { webp, porDefecto: opcionesWebP.defaultOptions, png, jpeg: decJPEG };
}

self.onmessage = async ({ data: { id, rutas, bytes, png, opciones } }) => {
  let c;
  try {
    codecs ??= cargar(rutas);
    c = await codecs;
  } catch (error) {
    codecs = null;
    self.postMessage({ id, error: String(error?.message || error), grave: true });
    return;
  }
  try {
    const imagen = png ? c.png.decode(bytes) : c.jpeg.decode(bytes.buffer, false);
    if (!imagen) throw new Error('no se ha podido leer la textura');
    const webp = c.webp.encode(imagen.data, imagen.width, imagen.height, { ...c.porDefecto, ...opciones });
    if (!webp) throw new Error('no se ha podido codificar en WebP');
    self.postMessage({ id, webp }, [webp.buffer]);
  } catch (error) {
    self.postMessage({ id, error: String(error?.message || error) });
  }
};
