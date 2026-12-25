-- ============================================================
-- BUNRIDER - Migración 143: RED VIAL LOCAL PARA RUTEO (pgRouting)
-- ------------------------------------------------------------
-- Objetivo: poder calcular la distancia REAL POR CARRETERA dentro de
-- Postgres, sin llamadas externas en runtime (nada de OSRM/Google al
-- cotizar).
--
-- Esta migración crea SOLO el esquema:
--   1) Extensión pgrouting (3.4.1, se instala en `public`, igual que
--      PostGIS, para que las funciones se llamen sin calificar con
--      `SET search_path = public`).
--   2) Tabla public.osm_ways: una fila por tramo de calle (arista del
--      grafo) importado de OpenStreetMap.
--        id            PK (pgRouting la usa como id de arista)
--        osm_id        id del way en OSM (trazabilidad / re-import)
--        highway       tipo de vía OSM (residential, tertiary, ...)
--        oneway        valor OSM de sentido único
--        length_m      largo del tramo en metros (calculado al importar)
--        cost          costo de recorrido en KM (para pgr_dijkstraCost)
--        reverse_cost  KM en sentido contrario (-1 = no se puede)
--        zone_id       ciudad dueña del tramo (filtra el grafo por ciudad)
--        the_geom      LineString 4326
--        source/target nodos del grafo (los asigna pgr_createTopology)
--   3) Índices: GIST(geometría) para el "nodo/vía más cercana" y btree
--      por source/target/zone_id.
--   4) RLS activo SIN políticas + REVOKE a anon/authenticated: la red
--      vial es interna (solo la leen funciones SECURITY DEFINER).
--
-- LO QUE NO HACE ESTA MIGRACIÓN: cargar las calles. Eso es un paso de
-- UNA VEZ POR CIUDAD con `scripts/import-osm-red-vial.mjs` (descarga
-- OSM, inserta por lotes, corre pgr_createTopology y reporta).
-- La tabla `osm_ways_vertices_pgr` (nodos) la crea pgr_createTopology
-- en ese momento; el script la deja con RLS y permisos cerrados.
--
-- COSTO: cero peticiones externas en runtime. Almacenamiento estimado
-- 1–5 MB por ciudad pequeña (ver DISTANCIA_POR_RUTA.md).
--
-- ROLLBACK:
--   DROP TABLE IF EXISTS public.osm_ways CASCADE;
--   DROP EXTENSION IF EXISTS pgrouting;
-- ============================================================

-- 1. Extensión (idempotente). Si el rol no puede crearla, activarla en
--    Dashboard → Database → Extensions → pgrouting y re-ejecutar.
CREATE EXTENSION IF NOT EXISTS pgrouting;

-- 2. Tabla de aristas (tramos de calle)
CREATE TABLE IF NOT EXISTS public.osm_ways (
  id bigserial PRIMARY KEY,
  osm_id bigint,
  name text,
  highway text,
  oneway text,
  length_m numeric(12,2),
  cost numeric(12,4),
  reverse_cost numeric(12,4),
  zone_id uuid REFERENCES public.zones(id) ON DELETE CASCADE,
  the_geom geometry(LineString, 4326) NOT NULL,
  source bigint,
  target bigint
);

COMMENT ON TABLE public.osm_ways IS
  'Red vial (OSM) para pgRouting: una fila por tramo de calle. Se carga con scripts/import-osm-red-vial.mjs (una vez por ciudad).';
COMMENT ON COLUMN public.osm_ways.cost IS
  'Largo del tramo en KM para pgr_dijkstraCost (agg_cost = km recorridos).';
COMMENT ON COLUMN public.osm_ways.reverse_cost IS
  'KM en sentido contrario; -1 = sentido único (no se puede recorrer al revés).';
COMMENT ON COLUMN public.osm_ways.zone_id IS
  'Ciudad (zones.id) dueña del tramo: el ruteo filtra el grafo por ciudad.';

-- 3. Índices
CREATE INDEX IF NOT EXISTS osm_ways_geom_gix ON public.osm_ways USING GIST (the_geom);
CREATE INDEX IF NOT EXISTS osm_ways_source_idx ON public.osm_ways (source);
CREATE INDEX IF NOT EXISTS osm_ways_target_idx ON public.osm_ways (target);
CREATE INDEX IF NOT EXISTS osm_ways_zone_idx ON public.osm_ways (zone_id);

-- 4. Seguridad: tabla interna, sin acceso directo de la app
ALTER TABLE public.osm_ways ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.osm_ways FROM anon, authenticated;
REVOKE ALL ON TABLE public.osm_ways FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.osm_ways TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.osm_ways_id_seq TO service_role;

-- 5. Verificación
SELECT 'extension pgrouting instalada en public' AS comprobacion,
       (SELECT count(*) = 1 FROM pg_extension e
          JOIN pg_namespace n ON n.oid = e.extnamespace
         WHERE e.extname = 'pgrouting' AND n.nspname = 'public')::text AS valor
UNION ALL
SELECT 'tabla osm_ways creada',
       (SELECT count(*) = 1 FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name = 'osm_ways')::text
UNION ALL
SELECT 'osm_ways sin acceso de anon/authenticated',
       (SELECT NOT has_table_privilege('anon', 'public.osm_ways', 'SELECT')
           AND NOT has_table_privilege('authenticated', 'public.osm_ways', 'SELECT'))::text
UNION ALL
SELECT 'pgr_dijkstraCost disponible',
       (SELECT count(*) >= 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.proname = 'pgr_dijkstracost')::text
UNION ALL
SELECT 'pgr_createTopology disponible',
       (SELECT count(*) >= 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.proname = 'pgr_createtopology')::text;
