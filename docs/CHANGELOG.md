# MeteoChiclana — Historial de cambios

Desde el 04-nov-2026 el detalle de cada cambio está en git (`git log`). Aquí se resume lo importante.

## 11-nov-2026 (tarde) — Modelo: Haiku 5.5
- El Oráculo pasa de Claude Haiku 4.5 a **Claude Haiku 5.5** (`claude-haiku-5-5`): generación más nueva y diez veces más barata por token ($0,10/$0,50 frente a $1/$5 por millón). Para volver atrás: `model: 'claude-haiku-4-5-20251001'`, `max_tokens: 350` y `temperature: 0.3` en `modules/chat.js`.
- Haiku 5.5 no admite `temperature` (se quita) y razona antes de responder: con `max_tokens` 350 dejaba respuestas vacías o cortadas (10/15 y 20/24 en las baterías). Sube a 2000.

## 11-nov-2026 (tarde) — Hora de los máximos, polen y menos relleno
- **`dbQuery`:** rechaza `MAX/MIN` junto a la hora sin agrupar (dijo que la máxima de ayer fue "a las 0h"; fue a las 12:11). El error explica cómo reescribir con `ORDER BY … LIMIT 1`.
- **Aire y polen:** el Oráculo recibe `aire_y_polen_MODELO` (lo mismo que la web, de `/aire`). Antes decía que no tenía datos de polen y recomendaba una app externa.
- **Prompt:** no predecir la hora de la presión mínima (la previsión no trae presión), no sacar otros días si no se preguntan, y como mucho una frase de aviso del temporal en preguntas que no van de eso.
- Batería: el test de presión acepta "ha bajado 3,1" para una tendencia de −3,1.

## 11-nov-2026 — Previsión del resto de hoy
- Durante el temporal (11-nov) el Oráculo comparó la borrasca de hoy con los 28,4 mm previstos para el **sábado**: desde el 04-nov no recibía la previsión de hoy. Nuevo campo `PRONOSTICO_FUTURO_resto_de_hoy` (lluvia sumada desde ahora hasta medianoche, probabilidad y viento máximos) y leyenda: temporal de hoy = `lluvia_REAL_hoy_mm` + resto de hoy; la previsión no trae presión, así que no debe predecir la hora de la presión mínima.

## 04-nov-2026 (noche) — Levante/Poniente, horas de sol y filtro de coletillas
- **Error nuestro en el prompt:** decía que el Levante sube la humedad y el Poniente la baja. Es al revés (en la costa de Cádiz el Levante es seco y el Poniente húmedo), y el Oráculo lo repetía. Corregido en las dos secciones donde aparecía.
- **`obtenerHorasSol`:** con `dias: 1` contaba las últimas 24 h desde ahora, no el día de ayer (6,4 h en vez de 7,4 h). Ahora acepta `fecha` y `dias` cuenta días completos sin hoy.
- **`limpiarEspeculacion()`:** quita incisos y frases con "típico de", "probablemente", "seguramente", "posiblemente". La regla del prompt y la temperatura 0.3 no bastaron.

## 04-nov-2026 (noche) — Temperatura del modelo
- `temperature: 0.3` en la llamada al Oráculo (antes el valor por defecto, 1.0). La regla del prompt no bastaba para quitar las explicaciones inventadas ("típico de otoño", "tras el paso de un frente").

## 04-nov-2026 (noche) — Especulación disfrazada
- El Oráculo dijo "probablemente un Poniente o Garbi" de una racha que vino del ESE (Levante), sin consultar la dirección. Regla nueva: nada de "probablemente", "típico de" ni causas sinópticas sin datos.
- Batería difícil: detecta vientos locales que no corresponden a la dirección real; "sin una gota" cuenta como 0 mm. Límite de longitud 750 en ambas baterías.

## 04-nov-2026 — Revisión de seguridad y robustez
- **Notificaciones a mano protegidas:** `/resumen-matutino` y `/test-lluvia` eran públicas (cualquiera podía mandar un Pushover al móvil). Ahora solo desde el servidor o la LAN.
- **Límite real del Oráculo:** 50 preguntas/día por IP aplicado en `/preguntar` (antes solo se pintaba en la web) y máximo 1000 caracteres por pregunta.
- **IP del visitante:** se toma de `CF-Connecting-IP`. Antes se usaba el primer valor de `X-Forwarded-For`, que el cliente puede inventar.
- El `debug` de `/preguntar` (SQL y errores internos) solo se envía a peticiones internas.
- Feedback: texto escapado en el email, tamaños acotados y tipos permitidos.
- Sensores Davis buscados por `data_structure_type` en todo el código, también en `grabador.js`.
- `grabador.js`: el cambio de día para la lluvia se calcula en hora de Madrid (antes UTC).
- Comentarios desfasados corregidos en `server.js` y `config.js` (`INSTALACION` marcado como obsoleto).

## 04-nov-2026 — Repositorio y documentación
- El proyecto pasa a git: repositorio privado `dumotica/meteochiclana`. `.gitignore` excluye `.env`, el script `maria`, volcados `.sql`, datos `.csv`, `node_modules` y copias manuales.
- Documentación propia: `README.md`, `docs/OPERACION.md`, `docs/DATOS.md`, `docs/ORACULO.md`, este fichero y `CLAUDE.md`.

## 04-nov-2026 (tarde) — Auditoría del Oráculo
- **Previsión separada de lo medido:** `PRONOSTICO_FUTURO_*` sin el día de hoy, campos `*_prevista`, `lluvia_REAL_hoy_mm` y `_LEYENDA`. Antes narraba como ocurrida una tormenta con granizo que solo estaba prevista (0,2 mm reales).
- **Intercepción directa:** fuera las preguntas compuestas, que respondía a medias; años < 2022 → "no hay datos" (antes "15 de marzo de 2021" devolvía marzo de 2026).
- **`dbQuery`:** solo lectura; rechazo con explicación de las trampas de dirección de viento; fechas etiquetadas con el día de la semana.
- Viento siempre en km/h. No inventar explicaciones ni vientos locales.
- **Sensor interior:** la consola pasó al lsid 566684 y el código buscaba 566688 leyendo `temp`/`hum` → web y Oráculo mostraban `--`. Ahora se busca por `data_structure_type === 4` y se leen `temp_in`/`hum_in`.
- **`lluvia_intensidad`** identificada como vuelcos/hora (mm/h = × 0,254; antes se interpretaba como mm/h × 100). Escala AEMET.
- Baterías de pruebas `tools/test_oraculo.js` (15/15) y `tools/test_oraculo_dificil.js` (24/24).

## 04-nov-2026 (17:15) — Días de la semana en la previsión
- Cada día de la previsión lleva su nombre (`dia: "domingo 8"`) y se cuenta por fecha de Madrid. Antes, por la tarde, "mañana" podía devolver pasado mañana y la IA llamaba "viernes 8" al domingo 8.

## 25-oct-2026
- Cambio de hora: `node-cron` cada minuto con zona horaria se desbocaba en la hora repetida. Los periodos fijos pasan a `setInterval`.

## 24-sep-2026 — Seguridad y datos frescos
- **Seguridad:** `express.static` servía toda la carpeta (código, `config.js`, copias de la base de datos, `node_modules`). Ahora hay una lista blanca sin índice automático.
- La semilla server-side (`window.__DAVIS_SEED__`) nunca se inyectaba porque `express.static` entregaba `index.html` antes que la ruta `/`. Corregido.
- La temperatura muestra "actualizado hace X" y se pone en gris con más de 5 min. Service worker `meteo-v2`. Logs de `meteo` con fecha.

## 11-13 ago-2026 — Separación
- La energía pasa al subsistema `jarvis-energia` (puerto 3010). `modules/energia.js` deja de cargarse.
- La piscina se unifica en el proyecto propio (puerto 3004). Se desactiva `modules/piscina.js`.

## Junio 2026
- Pool MariaDB con `dateStrings: true`: el Oráculo daba las horas con 2 h de retraso.

## Mayo 2026
- `/tendencia-extendida` (presión real del sensor a 1/3/6/12 h) inyectada en el Oráculo, con reglas de predicción.

## Abril 2026
- Calidad del aire y polen (Open-Meteo): 6 tarjetas, alertas y guardado automático en `registros_aire` cada 15 min.
- Correcciones: alerta de helada (consultaba el futuro en la base de datos), nombres amanecer/anochecer, estado del chat por sesión en vez de global, ETag desactivado, sin precarga de datos antiguos en los sensores.
- Oráculo más breve (`max_tokens` 350).
- Migración del Oráculo de Gemini 2.0 Flash a **Claude Haiku 4.5**, con memoria persistente en `chat_historial`.
