/**
 * BUNRIDER - Importa la RED VIAL (calles de OpenStreetMap) de UNA ciudad a
 * public.osm_ways para poder calcular distancia real por carretera con
 * pgRouting. Es un paso de UNA VEZ POR CIUDAD (se puede repetir para
 * actualizar las calles: reemplaza las filas de esa ciudad).
 *
 * USO
 *   node scripts/import-osm-red-vial.mjs "Socopó"
 *   node scripts/import-osm-red-vial.mjs "Mérida" sbp_xxx
 *
 * REQUIERE un Personal Access Token de Supabase en SUPABASE_ACCESS_TOKEN
 * (o como 2º argumento), igual que scripts/apply-sql.mjs:
 *   PowerShell:  $env:SUPABASE_ACCESS_TOKEN = 'sbp_...'
 *   Dashboard → Account → Access Tokens → Generate new token
 *
 * QUÉ HACE
 *   1. Lee el polígono de la ciudad (zones, zone_type = cobertura_general).
 *   2. Descarga de Overpass (OSM) las calles rodables dentro del bbox.
 *      (Esto es la ÚNICA descarga externa y ocurre aquí, en tu máquina.
 *       La app en runtime NO llama a nada: el ruteo es 100% Postgres.)
 *   3. Reemplaza atómicamente las filas de esa ciudad en public.osm_ways
 *      (si cabe en una sola consulta) y descarta lo que quede fuera del
 *      polígono de cobertura.
 *   4. Corre pgr_createTopology, crea el índice GIST de nodos y deja la
 *      tabla de nodos con RLS y permisos cerrados.
 *   5. Reporta: nº de tramos/nodos, tamaño en disco, barrios que quedan a
 *      >500 m de la red (usarían distancia aproximada) y prueba de ruta.
 *
 * COSTO: ~1-5 MB por ciudad pequeña; 0 peticiones externas en runtime.
 * Ver DISTANCIA_POR_RUTA.md.
 */

import { readFileSync, existsSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// Tipos de vía que puede recorrer un vehículo (se excluyen peatonales,
// escaleras, ciclovías, etc.)
const HIGHWAY_FILTER =
  '^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service)$'

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter'
]

const CHUNK_ROWS = 300
const MAX_QUERY_CHARS = 900_000

function readProjectRef() {
  const tempRef = resolve(root, 'supabase/.temp/project-ref')
  if (existsSync(tempRef)) return readFileSync(tempRef, 'utf8').trim()

  for (const envFile of ['.env.local', '.env.production']) {
    const path = resolve(root, envFile)
    if (!existsSync(path)) continue
    const match = readFileSync(path, 'utf8').match(/VITE_SUPABASE_URL=https:\/\/([a-z0-9]+)\.supabase\.co/)
    if (match) return match[1]
  }
  return ''
}

const [, , cityArg, tokenArg] = process.argv

function fail(message) {
  console.error(`❌ ${message}`)
  process.exitCode = 1
}

if (!cityArg) {
  fail('Uso: node scripts/import-osm-red-vial.mjs "<Nombre de la ciudad>" [token]')
  process.exit(1)
}

const token = tokenArg || process.env.SUPABASE_ACCESS_TOKEN || ''
if (!token) {
  fail('Falta SUPABASE_ACCESS_TOKEN (Personal Access Token de Supabase).')
  console.error("   PowerShell:  $env:SUPABASE_ACCESS_TOKEN = 'sbp_...'")
  process.exit(1)
}

const projectRef = readProjectRef()
if (!projectRef) {
  fail('No se pudo determinar el project-ref (revisa supabase/.temp/project-ref o .env.local).')
  process.exit(1)
}

/** Ejecuta SQL con la Management API y devuelve las filas. */
async function sql(query) {
  const res = await fetch(`https://api.supabase.com/v1/projects/${projectRef}/database/query`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ query })
  })

  const text = await res.text()
  if (!res.ok) {
    throw new Error(`Management API ${res.status}: ${text.slice(0, 500)}`)
  }
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

const q = (value) => `'${String(value).replace(/'/g, "''")}'`

function haversineMeters(a, b) {
  const R = 6371000
  const toRad = (v) => (v * Math.PI) / 180
  const dLat = toRad(b.lat - a.lat)
  const dLng = toRad(b.lon - a.lon)
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)))
}

async function fetchOverpass(query) {
  for (const url of OVERPASS_ENDPOINTS) {
    try {
      console.log(`→ Overpass: ${url}`)
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          // Overpass exige un User-Agent descriptivo: sin esta cabecera
          // responde HTTP 406 (comprobado el 25/12/2026).
          'User-Agent': 'BunRider-Import/1.0 (red vial OSM; ridesocopo)'
        },
        body: `data=${encodeURIComponent(query)}`
      })
      if (!res.ok) {
        console.error(`   respondió ${res.status}`)
        continue
      }
      const data = await res.json()
      if (data?.remark) {
        console.error(`   aviso de Overpass: ${data.remark}`)
      }
      if (Array.isArray(data?.elements) && data.elements.length > 0) return data.elements
      console.error('   no devolvió elementos, probando el siguiente servidor')
    } catch (err) {
      console.error(`   falló: ${err?.message || err}`)
    }
  }
  throw new Error('Ningún servidor Overpass respondió con calles')
}

async function main() {
  console.log(`→ Proyecto: ${projectRef}`)
  console.log(`→ Ciudad:   ${cityArg}`)

  // 1. Zona + bbox desde el polígono
  const zones = await sql(`
    SELECT z.id, z.name,
           ST_XMin(z.polygon) AS xmin, ST_YMin(z.polygon) AS ymin,
           ST_XMax(z.polygon) AS xmax, ST_YMax(z.polygon) AS ymax
    FROM public.zones z
    WHERE z.zone_type = 'cobertura_general'
      AND z.is_active = TRUE
      AND lower(z.name) = lower(${q(cityArg)})
    LIMIT 1;
  `)

  const zone = Array.isArray(zones) ? zones[0] : null
  if (!zone) {
    throw new Error(`No existe una zona activa de cobertura general llamada "${cityArg}"`)
  }

  const bbox = `${zone.ymin},${zone.xmin},${zone.ymax},${zone.xmax}`
  console.log(`→ Zona:     ${zone.name} (${zone.id})`)
  console.log(`→ BBox:     ${bbox}`)

  // 2. Calles desde OSM
  const overpassQuery =
    `[out:json][timeout:120];` +
    `way["highway"~"${HIGHWAY_FILTER}"](${bbox});` +
    `out geom;`

  const elements = await fetchOverpass(overpassQuery)
  console.log(`→ Calles OSM descargadas: ${elements.length}`)

  // 3. Filas SQL
  const rows = []
  for (const el of elements) {
    if (el.type !== 'way' || !Array.isArray(el.geometry)) continue

    const points = el.geometry.filter((p) => p && Number.isFinite(p.lat) && Number.isFinite(p.lon))
    if (points.length < 2) continue

    let lengthM = 0
    for (let i = 1; i < points.length; i++) lengthM += haversineMeters(points[i - 1], points[i])
    if (lengthM <= 0) continue

    const km = lengthM / 1000
    const oneway = (el.tags?.oneway || 'no').toLowerCase()
    let cost = Number(km.toFixed(4))
    let reverseCost = Number(km.toFixed(4))
    if (oneway === 'yes' || oneway === 'true' || oneway === '1') reverseCost = -1
    else if (oneway === '-1') cost = -1

    const wkt = `LINESTRING(${points.map((p) => `${p.lon} ${p.lat}`).join(',')})`
    rows.push(
      `(${Number(el.id)}, ${q(el.tags?.name || '')}, ${q(el.tags?.highway || '')}, ${q(oneway)}, ` +
        `${lengthM.toFixed(2)}, ${cost}, ${reverseCost}, ${q(zone.id)}, ` +
        `ST_GeomFromText(${q(wkt)}, 4326))`
    )
  }

  if (rows.length === 0) {
    throw new Error('Overpass no devolvió calles utilizables para ese bbox')
  }

  // 4. Reemplazo de las filas de la ciudad (atómicamente si cabe en 1 query)
  const head = `DELETE FROM public.osm_ways WHERE zone_id = ${q(zone.id)};\n`
  const columns =
    'INSERT INTO public.osm_ways (osm_id, name, highway, oneway, length_m, cost, reverse_cost, zone_id, the_geom) VALUES\n'

  const statements = []
  for (let i = 0; i < rows.length; i += CHUNK_ROWS) {
    statements.push(columns + rows.slice(i, i + CHUNK_ROWS).join(',\n') + ';\n')
  }

  const clip = `
DELETE FROM public.osm_ways
 WHERE zone_id = ${q(zone.id)}
   AND NOT ST_Intersects(the_geom, (SELECT polygon FROM public.zones WHERE id = ${q(zone.id)}));
`

  const totalChars = head.length + statements.join('').length + clip.length
  const allInOne = totalChars <= MAX_QUERY_CHARS

  console.log(`→ Tramos a insertar: ${rows.length} (${Math.round(totalChars / 1024)} KB de SQL)`)

  if (allInOne) {
    await sql(`BEGIN;\n${head}${statements.join('')}${clip}\nCOMMIT;`)
    console.log('→ Red reemplazada en una sola transacción')
  } else {
    console.log('→ SQL grande: se envía por lotes (si falla a medias, vuelve a correr el script)')
    await sql(head)
    for (let i = 0; i < statements.length; i++) {
      await sql(statements[i])
      console.log(`   lote ${i + 1}/${statements.length}`)
    }
    await sql(clip)
  }

  // 5. Topología + seguridad de la tabla de nodos
  console.log('→ pgr_createTopology (puede tardar unos segundos)...')
  await sql(
    `SELECT public.pgr_createTopology('public.osm_ways', 0.00001, 'the_geom', 'id', 'source', 'target', 'true', true);`
  )

  await sql(`
ALTER TABLE public.osm_ways_vertices_pgr ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.osm_ways_vertices_pgr FROM anon, authenticated;
REVOKE ALL ON TABLE public.osm_ways_vertices_pgr FROM PUBLIC;
GRANT SELECT ON TABLE public.osm_ways_vertices_pgr TO service_role;
CREATE INDEX IF NOT EXISTS osm_ways_vertices_geom_gix ON public.osm_ways_vertices_pgr USING GIST (the_geom);
ANALYZE public.osm_ways;
ANALYZE public.osm_ways_vertices_pgr;
`)

  // 6. Reporte
  const stats = await sql(`
    SELECT (SELECT count(*) FROM public.osm_ways WHERE zone_id = ${q(zone.id)}) AS tramos,
           (SELECT count(*) FROM public.osm_ways WHERE zone_id = ${q(zone.id)} AND source IS NULL) AS sin_nodo,
           (SELECT count(*) FROM public.osm_ways_vertices_pgr) AS nodos,
           pg_size_pretty(pg_total_relation_size('public.osm_ways'::regclass)) AS tam_osm_ways,
           pg_size_pretty(pg_total_relation_size('public.osm_ways_vertices_pgr'::regclass)) AS tam_nodos;
  `)
  console.log('\n📊 RED VIAL CARGADA')
  console.log(JSON.stringify(stats, null, 2))

  const farBarrios = await sql(`
    SELECT b.name AS barrio,
           round(ST_Distance(
             ST_SetSRID(ST_MakePoint(b.lng, b.lat), 4326)::geography,
             w.the_geom::geography
           )::numeric, 0) AS metros_a_la_red
    FROM public.barrios b
    CROSS JOIN LATERAL (
      SELECT w.the_geom
      FROM public.osm_ways w
      WHERE w.zone_id = ${q(zone.id)}
      ORDER BY w.the_geom <-> ST_SetSRID(ST_MakePoint(b.lng, b.lat), 4326)
      LIMIT 1
    ) w
    WHERE b.zone_id = ${q(zone.id)}
      AND b.is_active = TRUE
      AND b.lat IS NOT NULL AND b.lng IS NOT NULL
      AND ST_Distance(
            ST_SetSRID(ST_MakePoint(b.lng, b.lat), 4326)::geography,
            w.the_geom::geography
          ) > 500
    ORDER BY 2 DESC;
  `)

  if (Array.isArray(farBarrios) && farBarrios.length > 0) {
    console.log(
      `\n⚠️  ${farBarrios.length} barrio(s) quedan a más de 500 m de la red: usarían distancia aproximada y NO se cobra extra por km`
    )
    for (const b of farBarrios) console.log(`   - ${b.barrio}: ${b.metros_a_la_red} m`)
  } else {
    console.log('\n✅ Todos los barrios activos quedan a menos de 500 m de la red')
  }

  // Prueba de ruta con un viaje real (si existe RS-065046)
  const testRide = await sql(`
    SELECT r.tracking_code,
           public.get_route_distance(r.origin_lat, r.origin_lng, r.destination_lat, r.destination_lng) AS ruta,
           round((ST_Distance(
             ST_SetSRID(ST_MakePoint(r.origin_lng, r.origin_lat), 4326)::geography,
             ST_SetSRID(ST_MakePoint(r.destination_lng, r.destination_lat), 4326)::geography
           ) / 1000)::numeric, 2) AS recta_km
    FROM public.rides r
    WHERE r.tracking_code = 'RS-065046'
    LIMIT 1;
  `)

  if (Array.isArray(testRide) && testRide.length > 0) {
    console.log('\n🧪 Prueba con el viaje RS-065046 (referencia OSRM: 6.21 km)')
    console.log(JSON.stringify(testRide[0], null, 2))
  }

  console.log(
    '\n✅ Listo. Ahora el admin/encargado puede configurar "Km incluidos" y "$/km extra" en Admin → Precios por ciudad.'
  )
}

main().catch((err) => {
  fail(err?.message || String(err))
  process.exit(1)
})
