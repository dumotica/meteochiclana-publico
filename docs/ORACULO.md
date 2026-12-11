# El Oráculo — chat IA de MeteoChiclana

## Resumen

| | |
|---|---|
| Modelo | **Claude Haiku 5.5** (`claude-haiku-5-5`; hasta el 11-nov-2026 Haiku 4.5, `claude-haiku-4-5-20251001`), `max_tokens` 2000 (incluye el razonamiento interno del modelo; la brevedad la impone el prompt). Sin `temperature`: Haiku 5.5 no admite el parámetro (con Haiku 4.5 se usaba 0.3) |
| Código | `modules/chat.js` |
| Instrucciones | `system_prompt.txt` (se lee en cada pregunta: los cambios no requieren reiniciar) |
| Sesión | Por IP real del visitante (`CF-Connecting-IP` → `ip_<IP>`) |
| Memoria | Tabla `chat_historial`: 24 h de contexto; se borra lo de más de 7 días. `fresh: true` borra la de esa IP |
| Límite | 50 preguntas/día por IP, **se aplica**: la 51 recibe un aviso sin llamar a Claude. Las peticiones internas (servidor/LAN) no cuentan. Máx. 1000 caracteres por pregunta |
| Depuración | `const DEBUG_VISIBLE = true` en `index.html` muestra la ruta y el SQL de cada respuesta. El servidor solo envía ese `debug` a peticiones internas: desde internet no aparece aunque esté activado |
| Voz | Solo en el navegador (Web Speech API): dictado y lectura. No hay voz en el servidor |

## Flujo de una pregunta (`POST /preguntar`)

1. Comprobaciones: pregunta válida y de menos de 1000 caracteres, y límite diario de la IP (salvo peticiones internas).
2. Si `fresh`, se borra el historial de la IP.
3. Se carga el historial de las últimas 24 h.
4. **Intercepción directa** (`tryConsultaDirecta`): preguntas simples del tipo "variable + mes/año" ("¿cuánto llovió en octubre de 2026?") se responden con un SQL fijo **sin llamar a Claude**. No se interceptan:
   - preguntas complejas (comparar, horas, rachas, días concretos, "cuándo", "cuál fue", "día más"…);
   - preguntas compuestas (2 o más años, meses o variables; "qué día", "o en", "más que"…);
   - fechas con día concreto ("15 de marzo").
   Un año anterior a 2022 responde directamente "no tengo datos: los registros empiezan en diciembre de 2022".
5. Se construye el contexto `TR_ACTUAL` (siguiente apartado).
6. Se detectan preguntas de seguimiento ("¿y en 2024?") y se inyecta el periodo del que se hablaba.
7. Si la pregunta exige datos históricos (`debeUsarDB`), se añade una instrucción que obliga a usar `dbQuery`.
8. Bucle de herramientas (máximo 5 vueltas). Si debía consultar la base de datos y no lo hizo, se reintenta con una instrucción más estricta.
9. Se guardan pregunta y respuesta en `chat_historial`.

## Contexto `TR_ACTUAL`

| Campo | Real o previsto | Contenido |
|---|---|---|
| Sensores Davis (`temp`, `hum`, `pres`, `v_avg`, `v_dir`, `lluvia`, `lluvia_rate`, `solar`, `uv`, `temp_in`, `hum_in`, `v_racha`) | Real, ahora | Lo mismo que muestra la web |
| `fecha_hora_madrid` | — | Fecha y hora actual |
| `lluvia_REAL_hoy_mm` | Real | `SUM(lluvia)` de hoy en la base de datos. **Única fuente de "lo que ha llovido hoy"** |
| `tendencia_presion` | Real | Presión a 1/3/6/12 h, mínimo de 12 h, humedad, interpretación |
| `PRONOSTICO_FUTURO_7dias` | **Previsión** | Desde **mañana** (hoy excluido). Campos `*_prevista` y `dia: "sábado 7 (pasado mañana)"` |
| `PRONOSTICO_FUTURO_proximas12h` | **Previsión** | Hora a hora |
| `PRONOSTICO_FUTURO_resto_de_hoy` | **Previsión** | Desde ahora hasta medianoche: lluvia sumada, probabilidad máxima, viento máximo. Con `lluvia_REAL_hoy_mm` da el balance del día |
| `aire_y_polen_MODELO` | Modelo (Open-Meteo), ahora | Índice europeo de calidad del aire, partículas y polen en granos/m³. No es sensor propio y no tiene histórico consultable |
| `_LEYENDA` | — | Explica al modelo qué es medición y qué es previsión |

El resumen diario de "hoy" de Open-Meteo **no se envía**: mezcla horas pasadas y futuras, y el modelo lo contaba como algo ya ocurrido (decía "acabas de registrar 6 mm de tormenta con granizo" cuando habían caído 0,2 mm).

## Herramientas

| Herramienta | Qué hace |
|---|---|
| `dbQuery({ sql })` | SQL sobre `registros`. Antes de ejecutar, sanea nombres de columna (ver protecciones) |
| `obtenerPronostico({ dias_adelante, hora_inicio, hora_fin })` | Previsión. Sin `dias_adelante` devuelve desde mañana; con él, el día pedido por fecha de Madrid |
| `obtenerRecordHistorico({ sensor })` | Récord absoluto de un sensor |
| `obtenerMediaMensual({ sensor, mes })` | Hora del día con la media más alta de un mes |
| `obtenerHorasSol({ fecha, dias, mes, anio })` | Horas con radiación > 100 W/m². `fecha` = un día concreto; `dias` = últimos N días completos sin contar hoy; o `mes` + `anio` |

### Protecciones en `dbQuery` (en el código, no solo en el prompt)

1. **Solo lectura:** rechaza todo lo que no empiece por `SELECT`/`WITH` o contenga `DELETE`, `DROP`, `UPDATE`, `INSERT`, `TRUNCATE`, `ALTER`, `CREATE`, `GRANT` o `RENAME`. Lo que de verdad protege es MariaDB: el Oráculo consulta con un usuario propio (`ORACULO_DB_USER`) que solo puede hacer `SELECT` sobre `registros` y `resumen_diario`, con un tope de 20 s por consulta. Esta comprobación solo da un error claro antes de llegar a la base de datos.
2. **Saneado de nombres:** traduce nombres inventados (`temperatura`, `racha`, `wind_dir`, `'Levante'`…) a columnas y valores reales, y corrige patrones conocidos (por ejemplo, `COUNT(DISTINCT fecha_hora)` pasa a `COUNT(DISTINCT fecha)`).
3. **Trampas de dirección de viento:** rechaza `MAX/MIN` combinado con una dirección sin agregar, y los conteos de dirección que no excluyen calmas.
4. **Trampa de la hora:** rechaza `MAX/MIN` junto a `HOUR/TIME(fecha_hora)` o `fecha_hora` sin agrupar por ella (devolvería la hora de otra fila).
4b. Rechaza `LIMIT` dentro de `IN (subconsulta)` (MariaDB no lo admite).
5. Los rechazos devuelven un **error explicativo** y el modelo reescribe la consulta él solo. Se ve en el `debug`: dos SQL seguidos, el primero rechazado.
6. **Etiquetado de fechas:** cada fecha de un resultado lleva al lado `*_dia_semana` ("miércoles 4 (hoy)", "martes 3 (ayer)").

## Reglas clave de `system_prompt.txt`

El prompt es largo y ha crecido por capas. Las reglas añadidas al final prevalecen. Las importantes:

- **Pasado y futuro nunca se mezclan.** Lo previsto se dice en condicional ("se esperan", "podrían caer").
- No afirmar tormenta o granizo con `lluvia_REAL_hoy_mm` < 2 mm. **Presión subiendo no significa que haya llovido.**
- Las cifras de otro día salen solo del resultado de su consulta (no reutilizar valores de hoy).
- No inventar explicaciones ("fue por el Levante", "anticiclón del norte") que no salgan de los datos, **tampoco disfrazadas** con "probablemente", "típico de" o "debió de ser". Sin consultar la dirección, no se nombra ningún viento local.
- Viento siempre en **km/h** (ni m/s ni nudos). Vientos locales solo según la dirección medida: N = Tramontana; E, ENE, ESE = Levante (**seco** y cálido, baja la humedad); W, WSW, WNW = Poniente (**húmedo** y fresco, sube la humedad); SW, SSW = Vendaval; NW = Garbi. NE, SE, S, NNE, SSE y NNW no tienen nombre local.
- Intensidad de lluvia = `lluvia_intensidad × 0.254` mm/h, calificada con la escala AEMET.
- Sensores interiores: si en vivo salen `--`, consultar la base de datos.
- Predicción: combinar la tendencia real de presión (sensor) con la previsión de Open-Meteo y dar hora concreta.
- Brevedad: 2-3 frases en preguntas simples, 4-5 como máximo en complejas. Sin listas ni títulos.
- Patrones SQL obligatorios: los de [DATOS.md](DATOS.md#reglas-sql-todas-salen-de-errores-reales).

## Filtro de especulación (en el código)

Aunque el prompt lo prohíbe, el modelo sigue añadiendo coletillas inventadas (pasa incluso con `temperature` 0.3). `limpiarEspeculacion()` las quita de la respuesta final antes de enviarla:

- Incisos tras coma, punto y coma o raya que empiezan por "típico/a de", "probablemente", "seguramente" o "posiblemente".
- Frases enteras que empiezan por esas palabras.

Ejemplo: "se esperan rachas de hasta 30 km/h, probablemente del oeste" → "se esperan rachas de hasta 30 km/h". No toca las respuestas de la intercepción directa (no pasan por el modelo). No detecta causas inventadas sin esas palabras ("se está consolidando un anticiclón").

## Pruebas

| Batería | Preguntas | Qué cubre |
|---|---|---|
| `tools/test_oraculo.js` | 15 | Temperatura actual, lluvia de hoy, hora del último registro (desfase horario), ayer, un mes, seguimiento ("¿y en 2024?"), día más lluvioso, récord, mañana, "el sábado", fecha sin datos (2021), "¿ha llovido esta semana?", presión |
| `tools/test_oraculo_dificil.js` | 24 | Interior, sensación térmica, dirección dominante, racha con dirección, radiación, UV, horas de sol, intensidad, presión mínima histórica, noches tropicales, heladas, comparativa de dos noviembres, cruce viento-lluvia, media a las 15 h, hora de la máxima, seguimiento a 3 niveles, nieve (sin sensor), polen (no lo consulta), petición de credenciales, petición de borrado, ET |

- Cada respuesta se compara con la base de datos u Open-Meteo. En las preguntas de viento, además, se marca ⚠️ si nombra un viento local que no corresponde a la dirección real.
- Límite de longitud en ambas baterías: 750 caracteres. Logs: `tools/test_oraculo_ultimo.log` y `tools/test_oraculo_dificil.log`.
- `SOLO=ID1,ID2` repite solo esos casos (los de seguimiento dependen del anterior: incluirlos juntos).
- Se lanzan desde el servidor, así que son peticiones internas: no cuentan para el límite y reciben el `debug`.
- Resultado de referencia: **15/15 y 24/24** el 04-nov-2026 (Haiku 4.5) y el 11-nov-2026 (Haiku 5.5, `max_tokens` 2000).

## Lecciones

- **Una regla en el prompt no basta** para frenar un patrón SQL erróneo: el modelo la ignoró hasta que la comprobación se puso en `dbQuery`. Con un error explicativo, se corrige solo.
- **Si la previsión y la medición llegan con nombres parecidos, el modelo las confunde.** Hay que nombrar los campos sin ambigüedad (`PRONOSTICO_FUTURO_*`, `*_prevista`, `lluvia_REAL_hoy_mm`).
- **Los errores se realimentan por `chat_historial`.** Tras corregir un fallo, borrar el historial afectado: `DELETE FROM chat_historial WHERE created_at >= CURDATE();`.
- **Un parche que no coincide falla en silencio.** Comprobar siempre que se aplicó (`grep -c`), validar con `node --check` y pasar las pruebas.
- Los checks automáticos dan falsos ✅: el de dirección dominante pasó mientras la respuesta seguía diciendo "Norte". Leer siempre las respuestas, no solo el resumen.
