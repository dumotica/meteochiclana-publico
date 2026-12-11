'use strict';
const ModbusRTU = require('modbus-serial');
const axios     = require('axios');
const cron      = require('node-cron');
const { CERBO_IP, CERBO_PORT, VRM_ID, VRM_TOKEN, VRM_BASE, INSTALACION, DAVIS_URL, pool } = require('./config');
const { toInt16, estructurarDatosPantalla } = require('./helpers');

const modbusClient  = new ModbusRTU();
let mbConectado     = false;
let mbConectando    = false;

async function modbusConectar() {
    if (mbConectado || mbConectando) return;
    mbConectando = true;
    for (let intento = 1; intento <= 3; intento++) {
        try {
            await modbusClient.connectTCP(CERBO_IP, { port: CERBO_PORT });
            modbusClient.setTimeout(3500);
            mbConectado  = true;
            mbConectando = false;
            console.log(`✅ Modbus TCP conectado a ${CERBO_IP}:${CERBO_PORT}`);
            return;
        } catch(e) {
            console.warn(`Modbus intento ${intento}/3: ${e.message}`);
            await new Promise(r => setTimeout(r, 1500 * intento));
        }
    }
    mbConectando = false;
    throw new Error('No se pudo conectar al Cerbo GX tras 3 intentos');
}

setInterval(async () => {
    if (!mbConectado) { try { await modbusConectar(); } catch(_) {} return; }
    try {
        modbusClient.setID(100);
        await modbusClient.readHoldingRegisters(843, 1);
    } catch(e) {
        console.warn('Modbus heartbeat fallido, reconectando:', e.message);
        mbConectado = false;
        try { modbusClient.close(); } catch(_) {}
        try { await modbusConectar(); } catch(_) {}
    }
}, 3 * 60 * 1000);

async function leer(unitId, registro, count) {
    if (!mbConectado) await modbusConectar();
    try {
        modbusClient.setID(unitId);
        const r = await modbusClient.readHoldingRegisters(registro, count);
        return r.data;
    } catch(e) {
        if (/ECONNRESET|ETIMEDOUT|not connected/i.test(e.message)) {
            mbConectado = false;
            try { modbusClient.close(); } catch(_) {}
        }
        throw e;
    }
}

async function leerCerbo() {
    if (!mbConectado) await modbusConectar();

    const r817 = await leer(100, 817, 1);
    const consumoTotal = r817[0];

    const r820 = await leer(100, 820, 1);
    const gridTotal = toInt16(r820[0]);

    let gridVolt = null, gridAmp = null;
    for (const { u, rv, ra } of [
        { u: 30,  rv: 2600, ra: 2601 },
        { u: 30,  rv: 2616, ra: 2617 },
        { u: 100, rv: 808,  ra: 809  },
        { u: 100, rv: 818,  ra: 819  },
    ]) {
        try {
            const [vRaw] = await leer(u, rv, 1);
            const [aRaw] = await leer(u, ra, 1);
            const gv = vRaw / 10, ga = toInt16(aRaw) / 10;
            if (gv >= 80 && gv <= 280) { gridVolt = +gv.toFixed(1); gridAmp = +ga.toFixed(1); break; }
        } catch(_) {}
    }
    if (gridVolt === null && Math.abs(gridTotal) > 5) {
        gridVolt = 230.0;
        gridAmp  = +(gridTotal / 230).toFixed(1);
    }

    const r842 = await leer(100, 842, 2);
    const batPotencia = toInt16(r842[0]);
    const batSOC      = r842[1];

    let batVolt = null, batAmp = null;
    try {
        const [raw840] = await leer(100, 840, 1);
        const [raw841] = await leer(100, 841, 1);
        let bv = null;
        if      (raw840 >= 4000 && raw840 <= 6500) bv = raw840 / 100;
        else if (raw840 >= 400  && raw840 <= 650)  bv = raw840 / 10;
        if (bv != null && bv > 20 && bv < 65) batVolt = +bv.toFixed(1);
        const ba = toInt16(raw841) / 10;
        if (Math.abs(ba) < 500) batAmp = +ba.toFixed(1);
    } catch(_) {}

    const batTemp = await getVrmTemp();
    // Temp de celda REAL del BMS por Modbus directo (unit 225): 262=media, 319=max celda.
    // Local y 100% fiable, sin depender de la nube VRM. Si falla -> null (anti-invencion).
    let batTempCelda = null, batTempCeldaMax = null;
    try {
      const s16 = n => (n > 32767 ? n - 65536 : n);
      const [tMed] = await leer(225, 262, 1);
      if (tMed !== undefined) batTempCelda = +(s16(tMed) * 0.1).toFixed(1);
      const [tMax] = await leer(225, 319, 1);
      if (tMax !== undefined) batTempCeldaMax = +(s16(tMax) * 0.1).toFixed(1);
    } catch (e) { /* lectura Modbus fallida -> null, no se inventa */ }
    const [pvTotal] = await leer(100, 850, 1);

    return {
        grid: { total: gridTotal, voltaje: gridVolt, corriente: gridAmp, exportando: gridTotal < -30 },
        consumo: { total: consumoTotal },
        bateria: {
            potencia: batPotencia, soc: batSOC, voltaje: batVolt, corriente: batAmp,
            estadoTexto: Math.abs(batPotencia) < 20 ? 'Inactiva' : batPotencia < 0 ? 'Descargando' : 'Cargando',
            temp: batTemp,
            tempCelda: batTempCelda,
            tempCeldaMax: batTempCeldaMax,
        },
        solar: { potencia: pvTotal, hoy_kwh: null },
        ts: new Date().toISOString(),
    };
}

// ── VRM temperatura batería ───────────────────────────────────────────────────
let vrmTempCache = { temp: null, ts: null };

async function getVrmTemp() {
    const ahora = Date.now();
    if (vrmTempCache.ts && ahora - vrmTempCache.ts < 120_000) return vrmTempCache.temp;
    if (!VRM_ID || !VRM_TOKEN) return null;
    try {
        const r = await axios.get(`${VRM_BASE}/installations/${VRM_ID}/diagnostics`,
            { headers: { 'x-authorization': 'Token ' + VRM_TOKEN }, timeout: 5000, params: { count: 1000 } });
        const records = r.data?.records ?? [];
        for (const rec of records) {
            const desc = (rec.description ?? '').toLowerCase();
            if (desc.includes('battery temperature') || desc.includes('temperatura batería')) {
                const val = parseFloat(rec.formattedValue ?? rec.rawValue);
                if (!isNaN(val) && val > -10 && val < 70) {
                    vrmTempCache = { temp: +val.toFixed(1), ts: ahora };
                    return vrmTempCache.temp;
                }
            }
        }
    } catch(e) {}
    return vrmTempCache.temp;
}

// ═══════════════════════════════════════════════════════════════════════════════
// VRM API — kWh solar MES y AÑO únicamente
// Para "hoy" usamos el acumulador local kwhHoyAcum que es más fiable:
//   - Se resetea a medianoche hora local (no UTC)
//   - Solo acumula cuando pvW > 10 W (sin ruido nocturno)
//   - No depende de la latencia/desfase de la API VRM
// ═══════════════════════════════════════════════════════════════════════════════
let vrmCache = { mes: null, anio: null, ts: null };

function sumar(records, campo) {
    const arr = records?.[campo];
    if (!arr || !Array.isArray(arr)) return 0;
    return arr.reduce((acc, e) => acc + (Array.isArray(e) ? (e[1] || 0) : (e || 0)), 0);
}
// DESPUÉS:
function calcSolarFromRecords(records) {
    // Pb = MPPT→batería, Pc = MPPT→consumo, Pg = MPPT→red
    // Verificado contra portal VRM: Pb+Pc+Pg = producción solar real
    if (records?.Pb != null || records?.Pc != null || records?.Pg != null) {
        return +Math.max(0, sumar(records, 'Pb') + sumar(records, 'Pc') + sumar(records, 'Pg')).toFixed(2);
    }
    // Fallback por si la instalación no tiene campos P
    if (records?.Gc != null || records?.Gb != null) {
        return +Math.max(0, sumar(records, 'Gc') + sumar(records, 'Gb')).toFixed(2);
    }
    return 0;
}
async function getVrmKwh() {
    const ahora = Date.now();
    if (vrmCache.ts && (ahora - vrmCache.ts) < 300_000) return vrmCache;
    if (!VRM_ID || !VRM_TOKEN) return vrmCache;

    const headers = { 'x-authorization': 'Token ' + VRM_TOKEN };
    const hoy = new Date();
    const startMes  = new Date(Date.UTC(hoy.getUTCFullYear(), hoy.getUTCMonth(), 1));
    const startAnio = new Date(Date.UTC(hoy.getUTCFullYear(), 0, 1));

    try {
        const [rMes, rAnio] = await Promise.all([
            axios.get(`${VRM_BASE}/installations/${VRM_ID}/stats`, { headers, timeout: 8000,
                params: { type:'kwh', interval:'months', start: Math.floor(startMes.getTime()/1000), end: Math.floor(ahora/1000) } }),
            axios.get(`${VRM_BASE}/installations/${VRM_ID}/stats`, { headers, timeout: 8000,
                params: { type:'kwh', interval:'years',  start: Math.floor(startAnio.getTime()/1000), end: Math.floor(ahora/1000) } }),
        ]);
        const kwhMes  = calcSolarFromRecords(rMes.data?.records);
        const kwhAnio = calcSolarFromRecords(rAnio.data?.records);
        vrmCache = { mes: kwhMes, anio: kwhAnio, ts: ahora };
        console.log(`VRM Solar — Mes: ${kwhMes} kWh, Año: ${kwhAnio} kWh`);
    } catch(e) {
        console.error('VRM API error:', e.response?.status, e.message);
    }
    return vrmCache;
}

// ── Acumulador local kWh hoy ──────────────────────────────────────────────────
let kwhHoyAcum = { valor: 0, fecha: null, tsUltima: null };

function acumularKwhHoy(pvW) {
    const hoy = new Date().toDateString(); // medianoche hora local
    if (kwhHoyAcum.fecha !== hoy) {
        kwhHoyAcum = { valor: 0, fecha: hoy, tsUltima: Date.now() };
        return;
    }
    const dt = kwhHoyAcum.tsUltima ? (Date.now() - kwhHoyAcum.tsUltima) / 3_600_000 : 1/60;
    if (pvW > 10) kwhHoyAcum.valor = +(kwhHoyAcum.valor + pvW * dt / 1000).toFixed(3);
    kwhHoyAcum.tsUltima = Date.now();
}

async function getKwhHoy() {
    // Siempre acumulador local — no VRM (ver nota arriba)
    return kwhHoyAcum.fecha === new Date().toDateString() ? kwhHoyAcum.valor : 0;
}

// ── Histórico circular 12h ────────────────────────────────────────────────────
const HIST_MAX = 720;
const historicoBuffer = [];

function guardarEnHistorico(datos) {
    historicoBuffer.push({
        ts:    Date.now(),
        solar: datos.solar?.potencia  ?? 0,
        bat:   datos.bateria?.potencia ?? 0,
        cons:  datos.consumo?.total    ?? 0,
        soc:   datos.bateria?.soc      ?? 0,
    });
    if (historicoBuffer.length > HIST_MAX) historicoBuffer.shift();
}

// 25-oct: antes era cron.schedule("* * * * *", ..., {timezone}) y en el cambio de hora de
// octubre node-cron lo disparo sin parar (fuga de 330 MB/30 min hasta reventar). Cada minuto
// no necesita zona horaria: setInterval no depende del reloj de pared. "enCurso" evita solapes.
let _histEnCurso = false;
setInterval(async () => {
    if (_histEnCurso) return;
    _histEnCurso = true;
    try {
        const c = await leerCerbo();
        acumularKwhHoy(c.solar.potencia || 0);
        guardarEnHistorico(c);
    } catch(_) {} finally { _histEnCurso = false; }
}, 60000);

// ── PVPC ──────────────────────────────────────────────────────────────────────
let pvpcCache = { precio: null, ts: null };

async function getPVPC() {
    const ahora = Date.now();
    if (pvpcCache.precio && pvpcCache.ts && (ahora - pvpcCache.ts) < 3_600_000) return pvpcCache.precio;
    try {
        const hoy = new Date().toISOString().split('T')[0];
        const url = `https://apidatos.ree.es/es/datos/mercados/precios-mercados-tiempo-real?time_trunc=hour&start_date=${hoy}T00:00&end_date=${hoy}T23:59&geo_ids=8741`;
        const r = await axios.get(url, { timeout: 5000 });
        const valores = r.data.included.find(x => x.id === '1001')?.attributes?.values || [];
        const hora = new Date().getHours();
        const entry = valores.find(v => new Date(v.datetime).getHours() === hora);
        if (entry) {
            pvpcCache = { precio: +(entry.value / 1000).toFixed(4), ts: ahora };
            return pvpcCache.precio;
        }
    } catch(_) {}
    return 0.18;
}

// ═══════════════════════════════════════════════════════════════════════════════
// RUTAS
// ═══════════════════════════════════════════════════════════════════════════════
function registerRoutes(app) {

    app.get('/energia-real', async (req, res) => {
        try {
            const datos = await leerCerbo();
            datos.solar.hoy_kwh = await getKwhHoy();
            res.json(datos);
        } catch(e) { res.status(500).json({ error: e.message }); }
    });

    app.get('/vrm-test', async (req, res) => {
        try {
            const vrm = await getVrmKwh();
            res.json({ ...vrm, hoy_acum: kwhHoyAcum });
        } catch(e) { res.status(500).json({ error: e.message }); }
    });

    app.get('/rendimiento', async (req, res) => {
        try {
            let radiacion = null, tempAire = 20, radiacionOk = false;
            try {
                const rD = await axios.get(DAVIS_URL, { timeout: 3000 });
                const c  = rD.data.data.conditions;
                const tr = estructurarDatosPantalla(c,
                    c.find(x => x.data_structure_type === 1),
                    c.find(x => x.data_structure_type === 3),
                    c.find(x => x.data_structure_type === 4)
                );
                {
                const rad = parseFloat(tr.solar);
                if (Number.isFinite(rad)) { radiacion = rad; radiacionOk = true; }
              }
                tempAire  = parseFloat(tr.temp)  || 20;
            } catch(_) {}

            const cerbo   = await leerCerbo();
            const pvW     = cerbo.solar.potencia  || 0;
            const soc     = cerbo.bateria.soc     || 0;
            const batW    = cerbo.bateria.potencia || 0;
            const kwh_hoy = await getKwhHoy();
            await getPVPC();

            const factorPOA = (() => {
                try {
                    const ahora  = new Date();
                    const LAT    = 36.4 * Math.PI/180;
                    const TILT   = 24   * Math.PI/180;
                    const AZ_PAN = 90   * Math.PI/180;
                    const doy  = Math.floor((ahora - new Date(ahora.getFullYear(),0,0)) / 86400000);
                    const B    = (360/365*(doy-81)) * Math.PI/180;
                    const decl = 23.45 * Math.sin(B) * Math.PI/180;
                    const horaUTC  = ahora.getUTCHours() + ahora.getUTCMinutes()/60;
                    const horaSol  = horaUTC - (6.15/15);
                    const omega    = (horaSol - 12) * 15 * Math.PI/180;
                    const sinElev  = Math.sin(LAT)*Math.sin(decl) + Math.cos(LAT)*Math.cos(decl)*Math.cos(omega);
                    if (sinElev <= 0.01) return 0;
                    const cosAzSol = (Math.sin(decl) - sinElev*Math.sin(LAT)) /
                                     (Math.sqrt(Math.max(0,1-sinElev**2)) * Math.cos(LAT));
                    let azSol = Math.acos(Math.max(-1, Math.min(1, cosAzSol)));
                    if (omega < 0) azSol = -azSol;
                    const cosInc = sinElev*Math.cos(TILT) +
                                   Math.sqrt(Math.max(0,1-sinElev**2))*Math.sin(TILT)*Math.cos(azSol - AZ_PAN);
                    if (cosInc <= 0) return 0.08;
                    const fDif = 0.15;
                    return Math.max(0, Math.min(1.5, (1-fDif)*(cosInc/sinElev) + fDif*(1+Math.cos(TILT))/2));
                } catch(_) { return 1; }
            })();

            const radPOA      = radiacion * factorPOA;
            const pot_teorica = INSTALACION.wp * (radPOA / 1000);
            const hora        = new Date().getHours();
            const horaUTC_hr  = new Date().getUTCHours();
            const hayProduccion = pvW > 50;
            const hayRadiacion  = radiacion > 80 && horaUTC_hr >= 7 && horaUTC_hr <= 18;

            const elevacionSolar = (() => {
                try {
                    const ahora = new Date();
                    const LAT   = 36.4 * Math.PI/180;
                    const doy   = Math.floor((ahora - new Date(ahora.getFullYear(),0,0)) / 86400000);
                    const B     = (360/365*(doy-81)) * Math.PI/180;
                    const decl  = 23.45 * Math.sin(B) * Math.PI/180;
                    const horaUTC = ahora.getUTCHours() + ahora.getUTCMinutes()/60;
                    const horaSol = horaUTC - (6.15/15);
                    const omega   = (horaSol - 12) * 15 * Math.PI/180;
                    const sinEl   = Math.sin(LAT)*Math.sin(decl) + Math.cos(LAT)*Math.cos(decl)*Math.cos(omega);
                    return Math.asin(sinEl) * 180/Math.PI;
                } catch(_) { return 45; }
            })();

            const solRasante = elevacionSolar < 15;
            const pocaLuz    = radiacion < 150;

            let eficiencia = null;
            if (hayProduccion && hayRadiacion && pot_teorica > 50)
                eficiencia = Math.min(100, Math.round((pvW / pot_teorica) * 100));
            else if (hayProduccion && !hayRadiacion)
                eficiencia = Math.min(100, Math.round((pvW / INSTALACION.wp) * 100));

            let alerta = null;
            if (elevacionSolar <= 0) {
                alerta = null;
            } else if (solRasante) {
                const fase = hora < 13 ? 'amanecer' : 'atardecer';
                alerta = { nivel: 'info', msg: `Sol bajo (${elevacionSolar.toFixed(1)}°) — ${fase}, producción baja es normal` };
            } else if (factorPOA < 0.15) {
                const dir = hora < 14 ? 'mañana — el sol llegará al panel por la tarde' : 'sombra';
                alerta = { nivel: 'info', msg: `Panel de espaldas al sol (${dir}) — producción difusa normal` };
            } else if (pocaLuz && radiacion > 0) {
                alerta = { nivel: 'info', msg: `Cielo cubierto (${radiacion} W/m²) — producción proporcional a la nubosidad` };
            } else if (eficiencia !== null) {
                // El modelo POA no descuenta las perdidas por reflexion (IAM): con el sol
                // muy angulado respecto al panel, pot_teorica sale inflada y la eficiencia
                // parece baja por geometria, no por suciedad. Con paneles al oeste esto
                // ocurre cada mañana. Solo se alerta de degradacion con el sol bien enfocado.
                const anguloFiable = factorPOA >= 0.70;
                if (!anguloFiable) alerta = { nivel: 'info',
                    msg: `Rendimiento ${eficiencia}% — sol muy angulado (POA ${Math.round(factorPOA*100)}%), no comparable` };
                else if (eficiencia < 50) alerta = { nivel: 'critico', msg: `Rendimiento crítico ${eficiencia}% — revisar MPPT o sombra total` };
                else if (eficiencia < 70) alerta = { nivel: 'warn',    msg: `Rendimiento bajo ${eficiencia}% — posible suciedad o sombra parcial` };
                else if (eficiencia < 85) alerta = { nivel: 'info',    msg: `Rendimiento correcto ${eficiencia}% — pérdidas normales por temperatura/ángulo` };
                else                      alerta = { nivel: 'ok',      msg: `Rendimiento excelente ${eficiencia}% ✓` };
            }

            const tempPanel   = +(tempAire + ((INSTALACION.noct - 20) / 800) * radiacion).toFixed(1);
            const perdidaTemp = radiacion > 50
                ? Math.abs(Math.round((tempPanel - 25) * INSTALACION.coef_temp * 100 * 10) / 10) : 0;

            let horasBat = null, horaCarga = null, estadoBat = 'inactiva';
            const bat_wh      = (soc / 100) * INSTALACION.bat_kwh * 1000;
            const potDescarga = -batW;
            if (batW > 80) {
                estadoBat = 'cargando';
                const mins = (((100-soc)/100) * INSTALACION.bat_kwh * 1000 / batW) * 60;
                horaCarga = new Date(Date.now() + mins*60_000).toLocaleTimeString('es-ES', { hour:'2-digit', minute:'2-digit' });
            } else if (potDescarga > 80) {
                estadoBat = 'descargando';
                horasBat  = +(bat_wh / potDescarga).toFixed(1);
            } else {
                estadoBat = soc >= 99 ? 'llena' : 'inactiva';
            }

            const vrm = await getVrmKwh();

            res.json({
                radiacion, radPOA: Math.round(radPOA), factorPOA: +factorPOA.toFixed(2),
                tempAire, tempPanel, perdidaTemp,
                pvW, pot_teorica: Math.round(pot_teorica),
                eficiencia, alerta,
                elevacion_solar: +elevacionSolar.toFixed(1),
                soc, batW, horasBat, horaCarga, estadoBat,
                kwh_hoy, kwh_mes: vrm.mes ?? 0, kwh_anio: vrm.anio ?? 0,
                ts: new Date().toISOString(),
            });
        } catch(e) { res.status(500).json({ error: e.message }); }
    });

    app.get('/energia-historico', (req, res) => res.json(historicoBuffer));

    app.get('/debug-cerbo', async (req, res) => {
        const rows = [];
        const checks = [
            { id:'consumo_817',     u:100, r:817, f:v => v[0]+' W' },
            { id:'grid_pot_820',    u:100, r:820, f:v => toInt16(v[0])+' W' },
            { id:'grid_v_808',      u:100, r:808, f:v => v[0]+' raw → '+v[0]/10+' V' },
            { id:'ET112_u30_r2600', u: 30, r:2600,f:v => v[0]+' raw → '+v[0]/10+' V' },
            { id:'bat_pot_842',     u:100, r:842, f:v => toInt16(v[0])+' W' },
            { id:'bat_soc_843',     u:100, r:843, f:v => v[0]+' %' },
            { id:'bat_v_840',       u:100, r:840, f:v => v[0]+' raw → /100='+v[0]/100+'V' },
            { id:'bat_a_841',       u:100, r:841, f:v => toInt16(v[0])/10+' A' },
            { id:'solar_850',       u:100, r:850, f:v => v[0]+' W' },
            ...Array.from({length:22}, (_,i) => 224+i).flatMap(u =>
                [24,26].map(r => ({ id:`🌡 unit${u} reg${r}`, u, r,
                    f: v => {
                        const raw = v[0];
                        if (raw===0||raw===65535) return raw+' (vacío)';
                        const asK = +(raw/10-273.15).toFixed(1), asC = +(raw/10).toFixed(1);
                        if (asK>0&&asK<60) return `raw=${raw} → ${asK}°C (K×10) ✅`;
                        if (asC>0&&asC<60) return `raw=${raw} → ${asC}°C (°C×10) ✅`;
                        return `raw=${raw} → K×10=${asK}°C  °C×10=${asC}°C`;
                    }
                }))
            ),
            { id:'sys_temp_r311', u:100, r:311, f:v => v[0]+' raw → '+(v[0]/10-273.15).toFixed(1)+'°C (K×10)' },
            { id:'sys_temp_r848', u:100, r:848, f:v => v[0]+' raw → '+(v[0]/10-273.15).toFixed(1)+'°C (K×10)' },
        ];
        for (const c of checks) {
            try { const data = await leer(c.u,c.r,1); const val=c.f(data); rows.push({id:c.id,ok:true,val,raw:data[0],hit:val.includes('✅')}); }
            catch(e) { rows.push({id:c.id,ok:false,val:e.message,raw:null,hit:false}); }
        }
        const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Debug Cerbo GX</title>
<style>body{font:13px monospace;background:#0d1117;color:#c9d1d9;padding:20px;margin:0}
h2{color:#58a6ff}table{border-collapse:collapse;width:100%;margin-top:15px}
th{background:#161b22;color:#58a6ff;padding:7px 12px;text-align:left;border:1px solid #30363d}
td{padding:5px 12px;border:1px solid #21262d}tr:nth-child(even){background:#161b22}
.hit{background:#0d2d0d!important;color:#3fb950;font-weight:bold}.err{color:#484f58}.ok{color:#3fb950}a{color:#58a6ff}
</style></head><body><h2>🔍 Debug Cerbo GX</h2>
<p>Hora: ${new Date().toLocaleString('es-ES')} | Modbus: <b style="color:${mbConectado?'#3fb950':'#f85149'}">${mbConectado?'CONECTADO':'DESCONECTADO'}</b></p>
<table><tr><th>Registro</th><th>Valor</th><th>Raw</th></tr>
${rows.map(r=>`<tr class="${r.hit?'hit':(!r.ok?'err':'')}"><td>${r.id}</td><td class="${r.ok?'ok':'err'}">${r.val}</td><td>${r.raw??'-'}</td></tr>`).join('')}
</table><p style="margin-top:20px">
<a href="/scan-modbus?unit=225&desde=20&hasta=70">/scan-modbus</a> | <a href="/energia-real">/energia-real</a> | <a href="/health">/health</a>
</p></body></html>`;
        res.send(html);
    });

    app.get('/scan-modbus', async (req, res) => {
        const unit=parseInt(req.query.unit||'225'), desde=parseInt(req.query.desde||'20'), hasta=parseInt(req.query.hasta||'70');
        const out = {};
        for (let r=desde; r<=hasta; r++) {
            try { const [raw]=await leer(unit,r,1); out[r]={raw,int16:toInt16(raw),div10:+(raw/10).toFixed(2),div100:+(raw/100).toFixed(3)}; }
            catch(e) { out[r]={error:e.message}; }
        }
        res.json({unit,desde,hasta,values:out});
    });
// ─────────────────────────────────────────────────────────────────────────────
//  AÑADIR EN energia.js — dentro de registerRoutes(app)
//  Pegar justo antes del último }  de registerRoutes
// ─────────────────────────────────────────────────────────────────────────────

// ── /historico — sirve la página HTML ────────────────────────────────────────
app.get('/historico', (req, res) =>
    res.sendFile(require('path').join(__dirname, '..', 'historico.html'))
);

// ── /api/energia-historico — datos desde energia_kwh_15min ────────────────────
app.get('/api/energia-historico', async (req, res) => {
    try {
        const modo = req.query.modo || 'dia';   // dia | semana | mes | anio
        const fecha = req.query.fecha || null;   // YYYY-MM-DD (opcional)

        let sql, params = [];

        if (modo === 'dia') {
            // Horas del día solicitado (default: hoy)
            const dia = fecha || new Date().toISOString().slice(0, 10);
            sql = `
                SELECT
                    DATE_FORMAT(fecha_hora, '%H:00') AS label,
                    ROUND(SUM(solar_consumo + red_consumo + bateria_consumo),    3) AS consumo,
                    ROUND(SUM(solar_consumo + solar_bateria + solar_red), 3) AS solar,
                    ROUND(SUM(red_consumo + red_bateria),  3) AS red_import,
                    ROUND(SUM(solar_red + bateria_red),  3) AS red_export,
                    ROUND(SUM(bateria_consumo),   3) AS bat_descarga,
                    ROUND(SUM(solar_bateria),     3) AS bat_carga
                FROM energia_kwh_15min
                WHERE DATE(fecha_hora) = ?
                GROUP BY HOUR(fecha_hora)
                ORDER BY HOUR(fecha_hora)
            `;
            params = [dia];

        } else if (modo === 'semana') {
            // Últimos 7 días agrupados por día
            sql = `
                SELECT
                    DATE_FORMAT(DATE(fecha_hora), '%d/%m') AS label,
                    DATE(fecha_hora) AS fecha_raw,
                    ROUND(SUM(solar_consumo + red_consumo + bateria_consumo),    2) AS consumo,
                    ROUND(SUM(solar_consumo + solar_bateria + solar_red), 2) AS solar,
                    ROUND(SUM(red_consumo + red_bateria),  2) AS red_import,
                    ROUND(SUM(solar_red),         2) AS red_export,
                    ROUND(SUM(bateria_consumo),   2) AS bat_descarga,
                    ROUND(SUM(solar_bateria),     2) AS bat_carga
                FROM energia_kwh_15min
                WHERE fecha_hora >= DATE_SUB(CURDATE(), INTERVAL 6 DAY)
                GROUP BY DATE(fecha_hora)
                ORDER BY DATE(fecha_hora)
            `;

        } else if (modo === 'mes') {
            // Días del mes solicitado (default: mes actual)
            const [anio, mes] = fecha
                ? fecha.split('-').map(Number)
                : [new Date().getFullYear(), new Date().getMonth() + 1];
            sql = `
                SELECT
                    DAY(fecha_hora) AS label,
                    DATE(fecha_hora) AS fecha_raw,
                    ROUND(SUM(solar_consumo + red_consumo + bateria_consumo),    2) AS consumo,
                    ROUND(SUM(solar_consumo + solar_bateria + solar_red), 2) AS solar,
                    ROUND(SUM(red_consumo + red_bateria),  2) AS red_import,
                    ROUND(SUM(solar_red),         2) AS red_export,
                    ROUND(SUM(bateria_consumo),   2) AS bat_descarga,
                    ROUND(SUM(solar_bateria),     2) AS bat_carga
                FROM energia_kwh_15min
                WHERE YEAR(fecha_hora) = ? AND MONTH(fecha_hora) = ?
                GROUP BY DATE(fecha_hora)
                ORDER BY DATE(fecha_hora)
            `;
            params = [anio, mes];

        } else if (modo === 'anio') {
            // Meses del año solicitado (default: año actual)
            const anio = fecha ? parseInt(fecha.split('-')[0]) : new Date().getFullYear();
            sql = `
                SELECT
                    DATE_FORMAT(fecha_hora, '%m/%Y') AS label,
                    ROUND(SUM(solar_consumo + red_consumo + bateria_consumo),    1) AS consumo,
                    ROUND(SUM(solar_consumo + solar_bateria + solar_red), 1) AS solar,
                    ROUND(SUM(red_consumo + red_bateria),  1) AS red_import,
                    ROUND(SUM(solar_red),         1) AS red_export,
                    ROUND(SUM(bateria_consumo),   1) AS bat_descarga,
                    ROUND(SUM(solar_bateria),     1) AS bat_carga
                FROM energia_kwh_15min
                WHERE YEAR(fecha_hora) = ?
                GROUP BY MONTH(fecha_hora)
                ORDER BY MONTH(fecha_hora)
            `;
            params = [anio];
        }

        const [rows] = await pool.query(sql, params);

        // Calcular autosuficiencia por fila
        const datos = rows.map(r => ({
            ...r,
            autosuf: r.consumo > 0
                ? Math.min(100, Math.round((1 - r.red_import / r.consumo) * 100))
                : 100
        }));

        // Totales del período
        const tot = datos.reduce((a, r) => ({
            consumo:      a.consumo      + r.consumo,
            solar:        a.solar        + r.solar,
            red_import:   a.red_import   + r.red_import,
            red_export:   a.red_export   + r.red_export,
            bat_descarga: a.bat_descarga + r.bat_descarga,
            bat_carga:    a.bat_carga    + r.bat_carga,
        }), { consumo:0, solar:0, red_import:0, red_export:0, bat_descarga:0, bat_carga:0 });

        tot.autosuf = tot.consumo > 0
            ? Math.min(100, Math.round((1 - tot.red_import / tot.consumo) * 100))
            : 100;

        res.json({ ok: true, modo, datos, totales: tot });

    } catch (e) {
        console.error('[/api/energia-historico]', e.message);
        res.status(500).json({ ok: false, error: e.message });
    }
});


    // ── POST /api/sala-solar — recibe datos del ESP32 ────────────────────────
    app.post("/api/sala-solar", async (req, res) => {
        try {
            const { temperatura, humedad, aire } = req.body;
            if (temperatura == null || humedad == null) return res.status(400).json({ ok: false, error: "Faltan datos" });
            await pool.query(
                "INSERT INTO sala_solar (temperatura, humedad, aire_estado) VALUES (?, ?, ?)",
                [temperatura, humedad, aire || 0]
            );
            res.json({ ok: true });
        } catch(e) {
            console.error("[POST /api/sala-solar]", e.message);
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // ── GET /api/sala-solar/ultimo — último registro ──────────────────────────
    app.get("/api/sala-solar/ultimo", async (req, res) => {
        try {
            const [[row]] = await pool.query(
                "SELECT temperatura, humedad, aire_estado, fecha_hora FROM sala_solar ORDER BY id DESC LIMIT 1"
            );
            res.json({ ok: true, ...row });
        } catch(e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // ── GET /api/sala-solar/historico — últimas 24h ───────────────────────────
    app.get("/api/sala-solar/historico", async (req, res) => {
        try {
            const [rows] = await pool.query(
                "SELECT fecha_hora, temperatura, humedad FROM sala_solar WHERE fecha_hora >= DATE_SUB(NOW(), INTERVAL 24 HOUR) ORDER BY fecha_hora"
            );
            res.json({ ok: true, datos: rows });
        } catch(e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });
// ═══════════════════════════════════════════════════════════════════════════
//  RUTAS DE CONSULTAS ENERGÉTICAS
//  Pegar DENTRO de registerRoutes(app), justo antes de su } de cierre
//  (en modules/energia.js, antes de la última llave de la función)
// ═══════════════════════════════════════════════════════════════════════════

// Sirve la página
app.get('/consultas', (req, res) =>
    res.sendFile(require('path').join(__dirname, '..', 'consultas.html'))
);

// Expresiones reutilizables (kWh)
const _SOLAR = '(solar_consumo+solar_bateria+solar_red)';
const _IMPORT = '(red_consumo+red_bateria)';
const _EXPORT = '(solar_red+bateria_red)';
const _BATDIS = 'bateria_consumo';
const _CARGA = '(solar_consumo+red_consumo+bateria_consumo)';
    const _AUTO = `(1-SUM(${_IMPORT})/NULLIF(SUM(${_CARGA}),0))*100`;

// ── 1. RESUMEN de un periodo (totales + autosuficiencia) ────────────────────
app.get('/api/q/resumen', async (req, res) => {
    try {
        const { desde, hasta } = req.query;              // YYYY-MM-DD
        const [[r]] = await pool.query(`
            SELECT
              ROUND(SUM(solar_consumo+red_consumo+bateria_consumo),1)  AS consumo,
              ROUND(SUM(${_SOLAR}),1)      AS solar,
              ROUND(SUM(${_IMPORT}),1)     AS importado,
              ROUND(SUM(${_EXPORT}),1)     AS exportado,
              ROUND(SUM(${_BATDIS}),1)     AS bateria,
              ROUND(${_AUTO},1)            AS autosuf,
              COUNT(DISTINCT DATE(fecha_hora)) AS dias
            FROM energia_kwh_15min
            WHERE fecha_hora >= ? AND fecha_hora < DATE_ADD(?, INTERVAL 1 DAY)`,
            [desde, hasta]);
        res.json({ ok: true, ...r });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ── 2. COMPARAR dos periodos ────────────────────────────────────────────────
app.get('/api/q/comparar', async (req, res) => {
    try {
        const { a_desde, a_hasta, b_desde, b_hasta } = req.query;
        const q = async (d, h) => {
            const [[r]] = await pool.query(`
                SELECT ROUND(SUM(solar_consumo+red_consumo+bateria_consumo),1) AS consumo,
                       ROUND(SUM(${_SOLAR}),1)  AS solar,
                       ROUND(SUM(${_IMPORT}),1) AS importado,
                       ROUND(SUM(${_EXPORT}),1) AS exportado,
                       ROUND(${_AUTO},1)        AS autosuf,
                       COUNT(DISTINCT DATE(fecha_hora)) AS dias
                FROM energia_kwh_15min
                WHERE fecha_hora >= ? AND fecha_hora < DATE_ADD(?, INTERVAL 1 DAY)`,
                [d, h]);
            return r;
        };
        res.json({ ok: true, a: await q(a_desde, a_hasta), b: await q(b_desde, b_hasta) });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ── 3. PERFIL por hora del día (media en un periodo) ────────────────────────
app.get('/api/q/perfil-horario', async (req, res) => {
    try {
        const { desde, hasta } = req.query;
        // energía media POR HORA del día: sumo por hora y día, luego promedio entre días
        const [rows] = await pool.query(`
            SELECT hora,
                   ROUND(AVG(c),3) AS consumo, ROUND(AVG(s),3) AS solar,
                   ROUND(AVG(i),3) AS importado, ROUND(AVG(e),3) AS exportado
            FROM (
              SELECT DATE(fecha_hora) d, HOUR(fecha_hora) hora,
                     SUM(solar_consumo+red_consumo+bateria_consumo) c, SUM(${_SOLAR}) s,
                     SUM(${_IMPORT}) i, SUM(${_EXPORT}) e
              FROM energia_kwh_15min
              WHERE fecha_hora >= ? AND fecha_hora < DATE_ADD(?, INTERVAL 1 DAY)
              GROUP BY DATE(fecha_hora), HOUR(fecha_hora)
            ) t
            GROUP BY hora ORDER BY hora`, [desde, hasta]);
        res.json({ ok: true, datos: rows });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ── 4. FRANJAS 2.0TD (punta/llano/valle) ────────────────────────────────────
app.get('/api/q/franjas', async (req, res) => {
    try {
        const { desde, hasta } = req.query;
        const franja = `CASE
            WHEN DAYOFWEEK(fecha_hora) IN (1,7) THEN 'valle'
            WHEN HOUR(fecha_hora) < 8 THEN 'valle'
            WHEN HOUR(fecha_hora) BETWEEN 10 AND 13 THEN 'punta'
            WHEN HOUR(fecha_hora) BETWEEN 18 AND 21 THEN 'punta'
            ELSE 'llano' END`;
        const [rows] = await pool.query(`
            SELECT ${franja} AS franja,
                   ROUND(SUM(solar_consumo+red_consumo+bateria_consumo),1) AS consumo,
                   ROUND(SUM(${_SOLAR}),1)  AS solar,
                   ROUND(SUM(${_IMPORT}),1) AS importado,
                   ROUND(SUM(${_EXPORT}),1) AS exportado
            FROM energia_kwh_15min
            WHERE fecha_hora >= ? AND fecha_hora < DATE_ADD(?, INTERVAL 1 DAY)
            GROUP BY franja`, [desde, hasta]);
        res.json({ ok: true, datos: rows });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ── 5. RANKINGS (mejores/peores días) ───────────────────────────────────────
app.get('/api/q/ranking', async (req, res) => {
    try {
        const metrica = ({solar:_SOLAR, consumo:'consumo_total',
                          importado:_IMPORT, exportado:_EXPORT})[req.query.metrica] || _SOLAR;
        const orden = req.query.orden === 'asc' ? 'ASC' : 'DESC';
        const [rows] = await pool.query(`
            SELECT DATE(fecha_hora) AS dia, ROUND(SUM(${metrica}),2) AS valor
            FROM energia_kwh_15min
            GROUP BY DATE(fecha_hora)
            ORDER BY valor ${orden} LIMIT 15`);
        res.json({ ok: true, datos: rows });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ── 6. SERIE mensual (todos los meses con datos) ────────────────────────────
app.get('/api/q/mensual', async (req, res) => {
    try {
        const [rows] = await pool.query(`
            SELECT DATE_FORMAT(fecha_hora,'%Y-%m') AS mes,
                   ROUND(SUM(solar_consumo+red_consumo+bateria_consumo),0) AS consumo,
                   ROUND(SUM(${_SOLAR}),0)  AS solar,
                   ROUND(SUM(${_IMPORT}),0) AS importado,
                   ROUND(SUM(${_EXPORT}),0) AS exportado,
                   ROUND(${_AUTO},0)        AS autosuf
            FROM energia_kwh_15min
            GROUP BY DATE_FORMAT(fecha_hora,'%Y-%m')
            ORDER BY mes`);
        res.json({ ok: true, datos: rows });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
}


module.exports = { leerCerbo, getKwhHoy, getVrmKwh, registerRoutes };
