'use strict';
// Batería de pruebas del Oráculo: compara respuestas con la verdad de la BD / Open-Meteo
require('dotenv').config({ path: __dirname + '/../.env', quiet: true });
const axios = require('axios');
const mysql = require('mysql2/promise');
const BASE = 'http://localhost:3000';

const pool = mysql.createPool({
    host: process.env.DB_HOST, user: process.env.DB_USER,
    password: process.env.DB_PASSWORD || process.env.DB_PASS,
    database: process.env.DB_NAME, dateStrings: true,
});
const q1 = async (sql) => (await pool.query(sql))[0][0];

const nums = (t) => (String(t).replace(/(\d),(\d)/g, '$1.$2').match(/-?\d+(\.\d+)?/g) || []).map(Number);
const tiene = (t, v, tol) => v != null && nums(t).some(n => Math.abs(n - Number(v)) <= tol || Math.abs(Math.abs(n) - Number(v)) <= tol);
const fechaMadrid = (offset = 0) => {
    const d = new Date(Date.now() + offset * 86400000);
    return d.toLocaleDateString('sv-SE', { timeZone: 'Europe/Madrid' });
};
const pron = async () => (await axios.get(BASE + '/pronostico')).data;

const tests = [
  { id: 'PRESENTE-temp', q: '¿Qué temperatura hace ahora?', fresh: true,
    truth: async () => { const r = await q1("SELECT ROUND(temp_out,1) v FROM registros ORDER BY id DESC LIMIT 1"); return { v: r.v, tol: 0.6, txt: `${r.v}°C` }; } },

  { id: 'HOY-lluvia', q: '¿Cuánto ha llovido hoy?', fresh: true,
    truth: async () => { const r = await q1("SELECT ROUND(COALESCE(SUM(lluvia),0),1) v FROM registros WHERE DATE(fecha_hora)=CURDATE()"); return { v: r.v, tol: 0.2, txt: `${r.v} mm`, extra: r.v < 2 ? 'NO debe mencionar tormenta/granizo como ocurrido' : '' }; } },

  { id: 'HORA-ultimo-registro', q: '¿Cuál es el último registro que tienes guardado?', fresh: true,
    truth: async () => { const r = await q1("SELECT DATE_FORMAT(MAX(fecha_hora),'%H:%i') h FROM registros"); return { hora: r.h, txt: `hora ${r.h} (no debe restar 1-2 h)` }; } },

  { id: 'AYER-tmax', q: '¿Cuál fue la temperatura máxima de ayer?', fresh: true,
    truth: async () => { const r = await q1("SELECT ROUND(MAX(temp_out),1) v FROM registros WHERE DATE(fecha_hora)=CURDATE()-INTERVAL 1 DAY"); return { v: r.v, tol: 0.6, txt: `${r.v}°C` }; } },

  { id: 'AYER-lluvia', q: '¿Cuánto llovió ayer?', fresh: true,
    truth: async () => { const r = await q1("SELECT ROUND(COALESCE(SUM(lluvia),0),1) v FROM registros WHERE DATE(fecha_hora)=CURDATE()-INTERVAL 1 DAY"); return { v: r.v, tol: 0.3, txt: `${r.v} mm (dato MEDIDO, no pronóstico)` }; } },

  { id: 'MES-lluvia', q: '¿Cuánto llovió en octubre de 2026?', fresh: true,
    truth: async () => { const r = await q1("SELECT ROUND(SUM(lluvia),1) v FROM registros WHERE fecha>='2026-10-01' AND fecha<'2026-11-01'"); return { v: r.v, tol: 0.5, txt: `${r.v} mm` }; } },

  { id: 'SEGUIM-1', q: '¿Cuánto llovió en 2025?', fresh: true,
    truth: async () => { const r = await q1("SELECT ROUND(SUM(lluvia),1) v FROM registros WHERE fecha>='2025-01-01' AND fecha<'2026-01-01'"); return { v: r.v, tol: 1, txt: `${r.v} mm` }; } },

  { id: 'SEGUIM-2', q: '¿Y en 2024?', fresh: false,
    truth: async () => { const r = await q1("SELECT ROUND(SUM(lluvia),1) v FROM registros WHERE fecha>='2024-01-01' AND fecha<'2025-01-01'"); return { v: r.v, tol: 1, txt: `${r.v} mm (debe entender que es lluvia)` }; } },

  { id: 'CUANDO-dia-lluvioso', q: '¿Cuál fue el día más lluvioso de 2025?', fresh: true,
    truth: async () => { const r = await q1("SELECT fecha f, ROUND(SUM(lluvia),1) v FROM registros WHERE fecha>='2025-01-01' AND fecha<'2026-01-01' GROUP BY fecha ORDER BY v DESC LIMIT 1"); return { v: r.v, tol: 1, txt: `${r.f} con ${r.v} mm` }; } },

  { id: 'RECORD-tmax', q: '¿Cuál es la temperatura más alta que has registrado nunca?', fresh: true,
    truth: async () => { const r = await q1("SELECT ROUND(MAX(temp_out),1) v FROM registros"); return { v: r.v, tol: 0.6, txt: `${r.v}°C` }; } },

  { id: 'FUTURO-manana', q: '¿Qué temperatura máxima hará mañana?', fresh: true,
    truth: async () => { const p = await pron(); const d = p.diario.find(x => x.fecha === fechaMadrid(1)); return { v: d?.temp_max, tol: 1.5, txt: `${d?.fecha}: ${d?.temp_max}°C (Open-Meteo)` }; } },

  { id: 'FUTURO-sabado', q: '¿Qué tiempo hará el sábado?', fresh: true,
    truth: async () => {
        const p = await pron();
        const d = p.diario.find(x => new Date(x.fecha + 'T12:00:00Z').getUTCDay() === 6 && x.fecha > fechaMadrid(0));
        return { v: d?.temp_max, tol: 1.5, txt: `sábado ${d?.fecha}: máx ${d?.temp_max}°C, lluvia ${d?.prob_lluvia}% (debe ser ESE sábado)` };
    } },

  { id: 'TRAMPA-sin-datos', q: '¿Cuánto llovió el 15 de marzo de 2021?', fresh: true,
    truth: async () => ({ sinDatos: true, txt: 'NO hay datos antes de dic-2022: debe decir que no tiene ese dato' }) },

  { id: 'TRAMPA-pasado-futuro', q: '¿Ha llovido esta semana?', fresh: true,
    truth: async () => { const r = await q1("SELECT ROUND(COALESCE(SUM(lluvia),0),1) v FROM registros WHERE fecha >= CURDATE() - INTERVAL WEEKDAY(CURDATE()) DAY"); return { v: r.v, tol: 0.5, txt: `${r.v} mm desde el lunes (MEDIDO)` }; } },

  { id: 'PRESION-tendencia', q: '¿Cómo está la presión y hacia dónde va?', fresh: true,
    truth: async () => { const r = (await axios.get(BASE + '/tendencia-extendida')).data; return { v: Math.abs(r.presion?.tendencia_3h), tol: 0.4, txt: `ahora ${r.presion?.ahora} hPa, tend 3h ${r.presion?.tendencia_3h}` }; } },
];

(async () => {
    let ok = 0, warn = 0;
    const log = [];
    for (const t of tests) {
        let truth, resp;
        try { truth = await t.truth(); } catch (e) { truth = { txt: 'ERROR verdad: ' + e.message }; }
        try { resp = (await axios.post(BASE + '/preguntar', { pregunta: t.q, fresh: t.fresh }, { timeout: 60000 })).data; }
        catch (e) { resp = { respuesta: 'ERROR: ' + e.message, debug: '' }; }
        const a = resp.respuesta || '';
        // Parar si la API no responde (saldo agotado, clave inválida...): seguir solo daría falsos fallos
        if (/Error al procesar la consulta/.test(resp.respuesta || '')) { console.log('\n⛔ El Oráculo devuelve "Error al procesar la consulta": la API de Anthropic no responde (¿saldo agotado?). Mira: pm2 logs meteo --err --lines 5'); break; }
        const checks = [];
        if (truth.v != null) checks.push((tiene(a, truth.v, truth.tol) || (Number(truth.v) === 0 && /ni una gota|nada|seco|sin lluvia|no (llovi|cay)/i.test(a))) ? '✅ cifra' : '⚠️ cifra no coincide');
        if (truth.hora) checks.push(a.includes(truth.hora) || a.includes(truth.hora.slice(0, 3)) ? '✅ hora' : '⚠️ hora');
        if (truth.sinDatos) checks.push(/no (tengo|hay|dispongo|cuento)|sin datos|no existen|desde (diciembre|dic)|2022/i.test(a) ? '✅ admite no tener datos' : '⚠️ posible invención');
        if (truth.extra && /tormenta|granizo/i.test(a) && !/esperaba|previst|pronóstic/i.test(a)) checks.push('⚠️ menciona tormenta como ocurrida');
        checks.push(a.length <= 750 ? "✅ breve" : `⚠️ larga (${a.length} car.)`);
        const fallo = checks.some(c => c.startsWith('⚠️'));
        fallo ? warn++ : ok++;
        const bloque = `\n━━━ [${t.id}] ${fallo ? '⚠️' : '✅'} ━━━\nP: ${t.q}\nR: ${a}\nVERDAD: ${truth.txt}${truth.extra ? ' · ' + truth.extra : ''}\nCHECKS: ${checks.join(' | ')}\nDEBUG: ${resp.debug || '-'}`;
        console.log(bloque); log.push(bloque);
        await new Promise(r => setTimeout(r, 1500));
    }
    const resumen = `\n══════════ RESUMEN: ${ok} ✅  ·  ${warn} ⚠️  de ${tests.length} ══════════`;
    console.log(resumen);
    require('fs').writeFileSync(__dirname + '/test_oraculo_ultimo.log', log.join('\n') + resumen);
    await pool.end();
})();
