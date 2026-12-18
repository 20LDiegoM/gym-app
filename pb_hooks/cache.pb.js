/// <reference path="../pb_data/types.d.ts" />

// Encabezados de caché para los archivos de la app.
// Sin esto Cloudflare guarda app.js y style.css por horas y, después de
// desplegar, el teléfono puede recibir el HTML nuevo con el CSS viejo.
// - Fotos de ejercicios e íconos: casi nunca cambian, se guardan una semana.
// - Todo lo demás (html, css, js, manifest, sw.js): "no-cache", es decir, se
//   puede guardar pero hay que preguntarle al servidor si cambió (respuesta 304 si no).
routerUse((e) => {
  const p = e.request.url.path;
  if (!p.startsWith("/api/") && !p.startsWith("/_/")) {
    const longCache = p.startsWith("/ex/") || p.startsWith("/icons/");
    e.response.header().set("Cache-Control", longCache ? "public, max-age=604800" : "no-cache");
  }
  return e.next();
});
