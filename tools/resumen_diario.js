// Rellena meteo_pascual.resumen_diario. Uso: node tools/resumen_diario.js --todo | --desde AAAA-MM-DD | AAAA-MM-DD
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env'), quiet: true });
const { pool } = require('../modules/config');
const { recalcularDia } = require('../modules/resumen_diario');
(async () => {
    const arg = process.argv[2], desde = arg === '--desde' ? process.argv[3] : null;
    let fechas;
    if (arg === '--todo' || desde) {
        const [rows] = await pool.query(`SELECT DISTINCT fecha FROM registros WHERE fecha IS NOT NULL ${desde ? 'AND fecha >= ?' : ''} ORDER BY fecha`, desde ? [desde] : []);
        fechas = rows.map(r => String(r.fecha).slice(0, 10));
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(arg || '')) fechas = [arg];
    else { console.log('Uso: node tools/resumen_diario.js --todo | --desde AAAA-MM-DD | AAAA-MM-DD'); process.exit(1); }
    const t0 = Date.now(); let ok = 0;
    for (const f of fechas) { if (await recalcularDia(f)) ok++; }
    console.log(`${ok} días recalculados en ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    await pool.end(); process.exit(0);
})().catch(e => { console.error(e.message); process.exit(1); });
