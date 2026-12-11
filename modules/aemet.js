'use strict';
// Avisos oficiales de AEMET para el LITORAL GADITANO (11-dic-2026).
// No pide nada a AEMET: lee el paquete CAP que JARVIS descarga cada hora (cron :23 de run_aemet_alerts_watchdog.js,
// área 61 Andalucía) en el fichero que indica AEMET_TAR. Así la clave de AEMET no se copia aquí.
// Solo lectura. Si el paquete tiene más de 3 h, no se enseña nada (mejor nada que un aviso caducado).
const fs = require('fs');

const TAR = process.env.AEMET_TAR;   // en .env; sin él no hay avisos de AEMET
const MAX_EDAD_MS = 3 * 3600 * 1000;
const ZONA = 'litoral gaditano';
const NIVELES = { amarillo: 1, naranja: 2, rojo: 3 };

const sinTildes = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const txt = (xml, tag) => {
    const m = String(xml).match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i'));
    return m ? m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&').trim() : null;
};
const bloques = (xml, tag) => String(xml).match(new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*?</${tag}>`, 'gi')) || [];

// tar POSIX: cabecera de 512 bytes (nombre 0-100, tamaño octal 124-136) + contenido en bloques de 512
function leerTar(buf) {
    const out = [];
    for (let off = 0; off + 512 <= buf.length;) {
        const nombre = buf.toString('utf8', off, off + 100).replace(/\0.*$/s, '');
        if (!nombre) break;
        const tam = parseInt(buf.toString('ascii', off + 124, off + 136).replace(/\0/g, '').trim() || '0', 8);
        out.push({ nombre, contenido: buf.toString('utf8', off + 512, off + 512 + tam) });
        off += 512 + Math.ceil(tam / 512) * 512;
    }
    return out;
}

function interpretar(xml) {
    const info = bloques(xml, 'info').find(i => /<language>\s*es/i.test(i)) || bloques(xml, 'info')[0];
    if (!info) return null;
    let nivel = null, fenomeno = null;
    for (const p of bloques(info, 'parameter')) {
        const n = txt(p, 'valueName') || '', v = txt(p, 'value') || '';
        if (/nivel/i.test(n)) nivel = sinTildes(v);
        if (/fenomeno|fenómeno/i.test(n)) fenomeno = v.split(';').pop();
    }
    const zonas = bloques(info, 'area').map(a => txt(a, 'areaDesc')).filter(Boolean);
    return { nivel, fenomeno, evento: txt(info, 'event'), descripcion: txt(info, 'description'),
             inicio: txt(info, 'onset'), fin: txt(info, 'expires'), zonas };
}

let cache = { data: null, ts: 0, mtime: 0 };
function avisosAemet(ahora = new Date()) {
    let st;
    try { st = fs.statSync(TAR); } catch (e) { return { ok: false, motivo: 'sin paquete de AEMET', avisos: [] }; }
    if (ahora - st.mtimeMs > MAX_EDAD_MS) return { ok: false, motivo: 'datos de AEMET con más de 3 h', avisos: [] };
    if (cache.data && cache.mtime === st.mtimeMs && ahora - cache.ts < 5 * 60 * 1000) return cache.data;
    const vistos = new Set(), avisos = [];
    for (const e of leerTar(fs.readFileSync(TAR))) {
        if (!e.nombre.endsWith('.xml')) continue;
        const a = interpretar(e.contenido);
        if (!a || !NIVELES[a.nivel]) continue;
        if (!a.zonas.some(z => sinTildes(z).includes(ZONA))) continue;
        const fin = a.fin ? new Date(a.fin) : null;
        if (fin && Number.isFinite(fin.getTime()) && fin < ahora) continue;
        const clave = [a.nivel, a.fenomeno, a.inicio, a.fin].join('|');
        if (vistos.has(clave)) continue;
        vistos.add(clave);
        avisos.push({ nivel: a.nivel, rango: NIVELES[a.nivel], fenomeno: a.fenomeno, descripcion: a.descripcion, inicio: a.inicio, fin: a.fin });
    }
    avisos.sort((x, y) => y.rango - x.rango || String(x.inicio).localeCompare(String(y.inicio)));
    const data = { ok: true, actualizado: new Date(st.mtimeMs).toISOString(), avisos };
    cache = { data, ts: Date.now(), mtime: st.mtimeMs };
    return data;
}

module.exports = { avisosAemet, leerTar, interpretar };
