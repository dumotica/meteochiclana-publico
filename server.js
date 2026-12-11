'use strict';
/* ════════════════════════════════════════════════════════════════════════════
   server.js  —  Punto de entrada principal (con inyección server-side)
   Módulos en /modules (documentación en README.md y docs/):
     config.js        → Express, lista blanca de estáticos, pool DB, constantes
     helpers.js       → conversión de datos Davis, IP del visitante, utilidades
     meteo.js         → pronóstico Open-Meteo, tiempo real Davis, tendencias, alertas, aire/polen
     notificaciones.js→ Pushover: resumen matutino y lluvia inminente
     chat.js          → El Oráculo (Claude Haiku 5.5 + herramientas SQL/previsión)
   NO se cargan: energia.js (desde 11-ago es jarvis-energia, :3010) y piscina (proyecto propio, :3004)
   ════════════════════════════════════════════════════════════════════════════ */
const path = require('path');
const fs = require('fs');
const axios = require('axios');
const { app, PORT, DAVIS_URL } = require('./modules/config');
const { estructurarDatosPantalla } = require('./modules/helpers');

// ── Registrar rutas de cada módulo ───────────────────────────────────────────
require('./modules/meteo').registerRoutes(app);
// [SEPARADO 11-ago-2026] Energia es ahora un subsistema propio:
//   el subsistema de energía de JARVIS (otro proyecto)
// require('./modules/energia').registerRoutes(app);
require('./modules/notificaciones').registerRoutes(app);
require('./modules/chat').registerRoutes(app);
require('./modules/resumen_diario').registerRoutes(app);   // 11-dic-2026: tabla de un día por fila + /anio-hidrologico
require('./modules/playa').registerRoutes(app);            // 11-dic-2026: /playa (La Barrosa)
require('./modules/graficas').registerRoutes(app);         // 11-dic-2026: /serie y /rosa
// [PISCINA-UNIFICADA 13-ago] desactivado: la piscina la lleva otro proyecto. // require('./modules/piscina').registerRoutes(app);

// ── Cache de datos Davis para inyección server-side ──────────────────────────
let davisCache = { datos: null, ts: 0, ultimoOk: null };

async function obtenerDatosDavisCache() {
    const ahora = Date.now();
    // Si el cache tiene menos de 30 segundos, devolverlo directamente
    if (davisCache.datos && (ahora - davisCache.ts) < 30000) {
        return davisCache.datos;
    }
    
    try {
        const r = await axios.get(DAVIS_URL, { timeout: 3000 });
        const c = r.data.data.conditions;
        const datos = estructurarDatosPantalla(
            c,
            c.find(x => x.data_structure_type === 1),
            c.find(x => x.data_structure_type === 3),
            c.find(x => x.data_structure_type === 4)
        );
        davisCache = { datos, ts: ahora, ultimoOk: ahora };
        console.log(`[server] Davis cache actualizado: ${datos.temp}°C`);
        return datos;
    } catch(e) {
        console.warn(`[server] Davis offline, sirviendo cache antiguo:`, e.message);
        // Si hay cache aunque sea antiguo, lo servimos
        if (davisCache.datos) return davisCache.datos;
        // Si no hay NADA, devolvemos datos por defecto
        return {
            temp: '--', sens: '--', hum: '--', pres: '--',
            v_avg: '0.0', v_dir: '--', lluvia: '0.0', lluvia_rate: '0',
            solar: '0', uv: '0', temp_in: '--', hum_in: '--', v_racha: '0.0',
            tend_pres: null
        };
    }
}

// ── Ruta raíz CON INYECCIÓN de datos ──────────────────────────────────────────
app.get('/', async (req, res) => {
    try {
        // Obtener datos del cache (máximo 30 segundos de antigüedad)
        const seedData = await obtenerDatosDavisCache();
        
        // Leer el HTML original
        let html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
        
        // Crear script de inyección
        const injectionScript = `
<script>
window.__DAVIS_SEED__ = ${JSON.stringify(seedData)};
window.__DAVIS_SEED_TS__ = ${davisCache.ultimoOk || 'null'};  // 24-sep: hora del dato (la pagina puede servirse cacheada)
console.log('[seed] Datos inyectados:', window.__DAVIS_SEED__);
</script>
`;
        // Inyectar justo después del <body> (para que esté disponible antes que cualquier otro script)
        html = html.replace('<body>', '<body>\n' + injectionScript);
        
        res.send(html);
    } catch(e) {
        console.error('[server] Error inyectando seed:', e.message);
        // Fallback: servir HTML sin inyección
        res.sendFile(path.join(__dirname, 'index.html'));
    }
});

// ── Arrancar servidor ─────────────────────────────────────────────────────────
// Ruta explícita para manifest.json (fallback)

app.get("/manifest.json", (req, res) => {

  res.type("application/manifest+json");

  res.sendFile(require("path").join(__dirname, "public", "manifest.json"));

});

// Servir iconos estáticos directamente

app.get("/icon-192.png", (req, res) => {

  res.sendFile(require("path").join(__dirname, "public", "icon-192.png"));

});

app.get("/icon-512.png", (req, res) => {

  res.sendFile(require("path").join(__dirname, "public", "icon-512.png"));

});

app.listen(PORT, () => {
    console.log(`🚀 Servidor en http://localhost:${PORT}`);
    console.log(`   módulos: meteo · energía · notificaciones · chat (piscina migrada a jarvis-core)`);
    console.log(`   ✅ Inyección server-side activada — datos visibles desde el primer milisegundo`);
});
