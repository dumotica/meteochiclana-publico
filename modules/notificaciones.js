'use strict';
const axios = require('axios');
const cron  = require('node-cron');
const { PUSHOVER_TOKEN, PUSHOVER_USER, DAVIS_URL } = require('./config');
const { estructurarDatosPantalla, esInterna } = require('./helpers');
const { fetchPronostico } = require('./meteo');

async function enviarResumenMatutino() {
    if (!PUSHOVER_TOKEN || !PUSHOVER_USER) {
        console.log('Pushover no configurado, saltando resumen');
        return;
    }
    try {
        const rD = await axios.get(DAVIS_URL, { timeout: 3000 }).catch(() => null);
        let tr = null;
        if (rD) {
            const c = rD.data.data.conditions;
            tr = estructurarDatosPantalla(c,
                c.find(x => x.data_structure_type === 1),
                c.find(x => x.data_structure_type === 3),
                c.find(x => x.data_structure_type === 4)
            );
        }

        const pronostico = await fetchPronostico().catch(() => null);
        const dHoy    = pronostico?.diario?.[0];
        const hManana = pronostico?.horario?.find(h => {
            const hr = new Date(h.fecha_hora).getHours();
            return hr >= 5 && hr <= 7;
        });

        // ── Punto de rocío y riesgo coche ────────────────────────────────────────
        // El coche (metal) se enfría por radiación nocturna 4-6°C por debajo del aire.
        // Hay que comparar la TEMPERATURA DE SUPERFICIE, no la del aire.
        let rocheCoche = 'Sin datos para calcular rocío';
        if (tr && tr.temp !== '--' && tr.hum !== '--') {
            const tempAire = dHoy?.temp_min ?? parseFloat(tr.temp);
            const humedad  = hManana?.hum ?? parseFloat(tr.hum);

            // Punto de rocío (fórmula Magnus simplificada)
            const rocio = +(tempAire - ((100 - humedad) / 5)).toFixed(1);

            // Enfriamiento radiativo estimado según nubosidad:
            // Cielo despejado (prob lluvia < 20%) → 5-6°C bajo el aire
            // Parcialmente nublado → 3°C
            // Nublado / lluvia → 1°C (las nubes devuelven IR)
            const probLluvia = dHoy?.prob_lluvia ?? 50;
            const enfriamiento = probLluvia < 20 ? 5.5 : probLluvia < 50 ? 3.0 : 1.0;
            const tempSuperficie = +(tempAire - enfriamiento).toFixed(1);

            if (tempSuperficie <= rocio) {
                rocheCoche = `🚗💧 Coche MOJADO: Superficie ~${tempSuperficie}°C ≤ Rocío ${rocio}°C`;
            } else if (tempSuperficie - rocio < 2) {
                rocheCoche = `🚗⚠️ Coche posiblemente húmedo: Superficie ~${tempSuperficie}°C ≈ Rocío ${rocio}°C`;
            } else {
                rocheCoche = `🚗✅ Coche SECO: Superficie ~${tempSuperficie}°C > Rocío ${rocio}°C`;
            }
        }

        const iconoCielo  = (prob, v) => prob>=70 ? '🌧️' : prob>=40 ? '⛅' : v>=50 ? '🌬️' : '☀️';
        const iconoViento = (kmh)     => kmh>=60 ? '🌪️' : kmh>=30 ? '💨' : kmh>=10 ? '🍃' : '🧘';

        const vAvg   = parseFloat(tr?.v_avg)   || 0;
        const vRacha = parseFloat(tr?.v_racha) || 0;
        const iconoH = dHoy ? iconoCielo(dHoy.prob_lluvia || 0, dHoy.viento_max || 0) : '🌤️';

        const lineas = [
            '🌄 Buenos días — Chiclana',
            new Date().toLocaleDateString('es-ES', { weekday:'long', day:'numeric', month:'long' })
                      .replace(/^\w/, c => c.toUpperCase()),
            '',
            rocheCoche,
            '',
            tr ? `🌡️ ${tr.temp}°C  |  ST: ${tr.sens || tr.temp}°C` : '🌡️ Sin datos',
            `${iconoViento(vRacha)} ${vAvg.toFixed(1)} km/h ${tr?.v_dir || ''}  (racha ${vRacha.toFixed(1)} km/h)`,
            tr && parseFloat(tr.lluvia) > 0 ? `🌧️ Lloviendo: ${tr.lluvia} mm hoy` : '☀️ Sin lluvia ahora',
            dHoy ? `💧 Prob lluvia: ${dHoy.prob_lluvia ?? '--'}%` : '',
            dHoy ? `${iconoH} Hoy: 🔥 ${dHoy.temp_max ?? '--'}°C  /  ❄️ ${dHoy.temp_min ?? '--'}°C  |  💨 ${dHoy.viento_max ?? '--'} km/h` : '',
        ].filter(Boolean);

        await axios.post('https://api.pushover.net/1/messages.json', {
            token: PUSHOVER_TOKEN, user: PUSHOVER_USER,
            title: `${iconoH} MeteoChiclana`, message: lineas.join('\n'), priority: 0,
        });
        console.log('✅ Resumen matutino enviado por Pushover');
    } catch(e) {
        console.error('❌ Error resumen matutino:', e.message);
    }
}

// Lunes a viernes a las 6:30 y 7:30
cron.schedule('30 6 * * 1-5', enviarResumenMatutino, { timezone: 'Europe/Madrid' });
cron.schedule('30 7 * * 1-5', enviarResumenMatutino, { timezone: 'Europe/Madrid' });
console.log('📅 Resumen matutino programado: 6:30 y 7:30 (L-V)');

// ── Alerta lluvia inminente ───────────────────────────────────────────────────
let ultimaAlertaLluvia = null;

async function comprobarLluviaInminente() {
    if (!PUSHOVER_TOKEN || !PUSHOVER_USER) return;

    const horaMin = parseInt(process.env.PUSHOVER_HORA || '6');
    const ahoraH  = new Date().getHours();
    if (ahoraH < horaMin) return;

    if (ultimaAlertaLluvia) {
        const diffH = (Date.now() - ultimaAlertaLluvia) / 3600000;
        if (diffH < 2) return;
    }

    try {
        const pronostico = await fetchPronostico().catch(() => null);
        if (!pronostico?.horario) return;

        // Calcular hora siguiente en Madrid
        const horaLocalStr = new Date().toLocaleString('es-ES', {
            timeZone: 'Europe/Madrid', hour: 'numeric', hour12: false
        });
        const horaLocalMadrid  = parseInt(horaLocalStr);
        const proximaHoraLocal = (horaLocalMadrid + 1) % 24;
        const esSiguienteDia   = horaLocalMadrid === 23;

        const hProxima = pronostico.horario.find(h => {
            const fh = new Date(h.fecha_hora);
            if (fh.getHours() !== proximaHoraLocal) return false;
            if (esSiguienteDia) {
                const manana = new Date();
                manana.setDate(manana.getDate() + 1);
                return fh.toDateString() === manana.toDateString();
            }
            return true;
        });

        if (!hProxima) {
            console.log('🌧️ Test: no se encontró slot para hora', proximaHoraLocal);
            return;
        }

        const prob   = hProxima.prob_lluvia ?? 0;
        const mm     = hProxima.lluvia ?? 0;
        const estado = hProxima.estado ?? '';
        const hora   = String(proximaHoraLocal).padStart(2, '0') + ':00';

        console.log(`🌧️ Slot encontrado: ${hProxima.fecha_hora} → ${prob}%`);

        if (prob >= 60) {
            const icono = prob >= 80 ? '🌧️' : '🌦️';
            const msg   = `A las ${hora}: ${prob}% de probabilidad de lluvia` +
                          (mm > 0 ? `, ${mm.toFixed(1)} mm estimados` : '') +
                          (estado ? `
${estado}` : '');

            await axios.post('https://api.pushover.net/1/messages.json', {
                token:    PUSHOVER_TOKEN,
                user:     PUSHOVER_USER,
                title:    `${icono} Lluvia probable en Chiclana`,
                message:  msg,
                priority: prob >= 80 ? 1 : 0,
                sound:    'rain'
            });
            ultimaAlertaLluvia = Date.now();
            console.log(`🌧️ Alerta lluvia enviada: ${prob}% a las ${hora}`);
        }
    } catch(e) {
        console.error('❌ Error alerta lluvia:', e.message);
    }
}

cron.schedule('0 * * * *', comprobarLluviaInminente, { timezone: 'Europe/Madrid' });
console.log('🌧️ Alerta lluvia inminente programada: cada hora en punto');

function registerRoutes(app) {
    // 04-nov-2026: antes eran públicas → cualquiera podía mandar notificaciones Pushover al móvil
    // abriendo dumotica.com/test-lluvia. Ahora solo desde el servidor o la LAN.
    const soloInterna = (req, res, next) => esInterna(req) ? next() : res.status(403).json({ ok: false, error: 'Solo acceso interno' });

    app.get('/resumen-matutino', soloInterna, async (req, res) => {
        await enviarResumenMatutino();
        res.json({ ok: true });
    });

    app.get('/test-lluvia', soloInterna, async (req, res) => {
        ultimaAlertaLluvia = null;
        await comprobarLluviaInminente();
        res.json({ ok: true, ultima: ultimaAlertaLluvia });
    });
}

module.exports = { registerRoutes };
