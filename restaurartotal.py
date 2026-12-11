import pandas as pd
import mysql.connector
from datetime import datetime
import numpy as np

import os

def _env(nombre):
    # 11-dic-2026: usuario y clave se leen de .env (nada de la instalación escrito en el código)
    for linea in open(os.path.join(os.path.dirname(os.path.abspath(__file__)), '.env')):
        if linea.startswith(nombre + '='):
            return linea.split('=', 1)[1].strip()
    raise RuntimeError(nombre + ' no está en .env')

config = {
    'user': _env('DB_USER'),
    'password': _env('DB_PASS'),
    'host': 'localhost',
    'database': 'meteo_pascual'
}

def limpiar(val):
    # Si es nulo, NaN o el guion de la Davis, devolvemos None (NULL en SQL)
    if pd.isna(val) or val == '--' or str(val).strip() == '':
        return None
    try:
        return float(str(val).replace(',', '.'))
    except:
        return str(val)

def importar():
    try:
        conn = mysql.connector.connect(**config)
        cursor = conn.cursor()
        
        print("📖 Leyendo CSV...")
        df = pd.read_csv('TODOS_mariadb.csv', dtype=str)
        
        # Convertir fecha para ordenar correctamente
        df['fecha_dt'] = pd.to_datetime(df['fecha'], dayfirst=True)
        df = df.sort_values(['fecha_dt', 'hora'])

        print("🌧️ Calculando lluvia acumulada diaria...")
        df['rain_val'] = df['Rain - mm'].apply(limpiar).fillna(0)
        # Agrupamos por la columna de fecha para el acumulado diario
        df['lluvia_acum_dia'] = df.groupby('fecha')['rain_val'].cumsum()

        print(f"🚀 Insertando {len(df)} registros...")
        
        sql = """
            INSERT INTO registros 
            (fecha, hora, fecha_hora, temp_in, hum_in, presion, temp_out, temp_out_max, 
             temp_out_min, sensacion_termica, hum_out, viento_avg, viento_racha, 
             viento_dir, viento_racha_dir, lluvia, lluvia_intensidad, radiacion_solar, 
             solar_max, uv_index, et) 
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
        """

        lote = []
        for _, r in df.iterrows():
            # Crear objeto datetime para la columna combinada
            try:
                f_hora_str = f"{r['fecha']} {r['hora']}"
                f_hora_dt = datetime.strptime(f_hora_str, "%d/%m/%Y %H:%M:%S")
            except:
                # Si falla el formato con segundos, probar sin ellos
                f_hora_dt = datetime.strptime(f_hora_str, "%d/%m/%Y %H:%M")

            lote.append((
                r['fecha_dt'].date(), # Columna fecha
                r['hora'],            # Columna hora
                f_hora_dt,            # Columna fecha_hora
                limpiar(r['Inside Temp - °C']),
                limpiar(r['Inside Hum - %']),
                limpiar(r['Barometer - hPa']),
                limpiar(r['Temp - °C']),
                limpiar(r['High Temp - °C']),
                limpiar(r['Low Temp - °C']),
                limpiar(r['Wind Chill - °C']),
                limpiar(r['Hum - %']),
                limpiar(r['Avg Wind Speed - km/h']),
                limpiar(r['High Wind Speed - km/h']),
                limpiar(r['Prevailing Wind Direction']),
                limpiar(r['High Wind Direction']),
                round(float(r['lluvia_acum_dia']), 2),
                limpiar(r['High Rain Rate - mm/h']),
                limpiar(r['Solar Rad - W/m^2']),
                limpiar(r['High Solar Rad - W/m^2']),
                limpiar(r['UV Index']),
                limpiar(r['ET - mm'])
            ))

            if len(lote) >= 1000:
                cursor.executemany(sql, lote)
                lote = []

        if lote:
            cursor.executemany(sql, lote)

        conn.commit()
        print("✅ Restauración completada con éxito.")
        
    except mysql.connector.Error as err:
        print(f"❌ Error: {err}")
    finally:
        if 'conn' in locals() and conn.is_connected():
            cursor.close()
            conn.close()

if __name__ == "__main__":
    importar()
