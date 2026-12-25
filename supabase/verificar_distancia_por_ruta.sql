-- ============================================================
-- BUNRIDER - Verificación del cobro por distancia (migraciones 143-147)
-- ------------------------------------------------------------
-- Ejecutar en el SQL Editor. NO modifica datos (bloques 1 y 2 solo
-- lectura; el bloque 3 corre en una transacción con ROLLBACK).
-- Documentación: DISTANCIA_POR_RUTA.md
-- ============================================================

-- 1) ESQUEMA, FUNCIONES Y PERMISOS -------------------------------------
SELECT 'pgrouting instalada en public' AS comprobacion,
       (SELECT count(*) = 1 FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
         WHERE e.extname = 'pgrouting' AND n.nspname = 'public')::text AS ok
UNION ALL
SELECT 'osm_ways con RLS y sin acceso de anon/authenticated',
       (SELECT relrowsecurity
           AND NOT has_table_privilege('anon', 'public.osm_ways', 'SELECT')
           AND NOT has_table_privilege('authenticated', 'public.osm_ways', 'SELECT')
          FROM pg_class WHERE oid = 'public.osm_ways'::regclass)::text
UNION ALL
SELECT 'city_fares.base_fare_usd nullable + included_km + price_per_km_usd',
       ((SELECT is_nullable = 'YES' FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'city_fares' AND column_name = 'base_fare_usd')
        AND (SELECT count(*) = 2 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'city_fares'
            AND column_name IN ('included_km', 'price_per_km_usd')))::text
UNION ALL
SELECT 'rides.distance_km + distance_charge_usd',
       (SELECT count(*) = 2 FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'rides'
           AND column_name IN ('distance_km', 'distance_charge_usd'))::text
UNION ALL
SELECT 'funciones: _distance_km, get_route_distance, admin_set_city_distance_fare',
       (SELECT count(*) = 3 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public'
           AND p.proname IN ('_distance_km', 'get_route_distance', 'admin_set_city_distance_fare'))::text
UNION ALL
SELECT 'trigger de auditoría de city_fares',
       (SELECT count(*) = 1 FROM pg_trigger WHERE tgname = 'trg_audit_city_fares' AND NOT tgisinternal)::text
UNION ALL
SELECT 'request_ride y request_ride_with_proof guardan la distancia',
       (SELECT count(*) = 2 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public'
           AND p.proname IN ('request_ride', 'request_ride_with_proof')
           AND pg_get_functiondef(p.oid) LIKE '%distance_charge_usd%')::text;

-- 2) ESTADO POR CIUDAD --------------------------------------------------
SELECT z.name AS ciudad,
       (SELECT count(*) FROM public.osm_ways w WHERE w.zone_id = z.id) AS tramos_red,
       to_regclass('public.osm_ways_vertices_pgr') IS NOT NULL AS hay_tabla_nodos,
       (SELECT count(*) FROM public.barrios b WHERE b.zone_id = z.id AND b.is_active) AS barrios,
       (SELECT count(*) FROM public.city_fares cf WHERE cf.zone_id = z.id) AS filas_tarifa
FROM public.zones z
WHERE z.zone_type = 'cobertura_general'
ORDER BY z.name;

-- Configuración de distancia de Socopó
SELECT cf.category, cf.base_fare_usd, cf.included_km, cf.price_per_km_usd, cf.is_active
FROM public.city_fares cf
JOIN public.zones z ON z.id = cf.zone_id
WHERE z.name = 'Socopó'
ORDER BY cf.category;

-- 3) PRUEBA DE RUTA REAL CON UN GRAFO SINTÉTICO (no deja datos) --------
-- Inserta 2 tramos falsos (1.70 km en total), verifica pgRouting y
-- calculate_fare, y deshace todo con ROLLBACK.
BEGIN;

CREATE TABLE IF NOT EXISTS public.osm_ways_vertices_pgr (
  id bigint PRIMARY KEY, cnt integer, chk integer, ein integer, eout integer,
  the_geom geometry(Point,4326)
);

INSERT INTO public.osm_ways_vertices_pgr (id, the_geom) VALUES
 (9000001, ST_SetSRID(ST_MakePoint(-70.8182177, 8.2347189), 4326)),
 (9000002, ST_SetSRID(ST_MakePoint(-70.8100000, 8.2347189), 4326)),
 (9000003, ST_SetSRID(ST_MakePoint(-70.8100000, 8.2420000), 4326));

INSERT INTO public.osm_ways (osm_id, name, highway, oneway, length_m, cost, reverse_cost, zone_id, the_geom, source, target)
SELECT 9000001, 'test A-B', 'residential', 'no', 904.0, 0.904, 0.904, z.id,
       ST_SetSRID(ST_MakeLine(ST_MakePoint(-70.8182177, 8.2347189), ST_MakePoint(-70.8100000, 8.2347189)), 4326),
       9000001, 9000002
FROM public.zones z WHERE z.name = 'Socopó';

INSERT INTO public.osm_ways (osm_id, name, highway, oneway, length_m, cost, reverse_cost, zone_id, the_geom, source, target)
SELECT 9000002, 'test B-C', 'residential', 'no', 798.0, 0.798, 0.798, z.id,
       ST_SetSRID(ST_MakeLine(ST_MakePoint(-70.8100000, 8.2347189), ST_MakePoint(-70.8100000, 8.2420000)), 4326),
       9000002, 9000003
FROM public.zones z WHERE z.name = 'Socopó';

UPDATE public.city_fares SET included_km = 1
 WHERE category = 'moto_basica'
   AND zone_id = (SELECT id FROM public.zones WHERE name = 'Socopó');

SELECT 'ruta A->C (esperado 1.70, source route)' AS caso,
       public._distance_km(8.2347189, -70.8182177, 8.2420000, -70.8100000,
         (SELECT id FROM public.zones WHERE name = 'Socopó'))::text AS resultado
UNION ALL
SELECT 'calculate_fare (esperado extra 0.50 y total 2.00)',
       public.calculate_fare(8.2347189, -70.8182177, 8.2420000, -70.8100000, 'moto_basica')::text
UNION ALL
SELECT 'get_route_distance (esperado 1.70, route)',
       public.get_route_distance(8.2347189, -70.8182177, 8.2420000, -70.8100000)::text;

ROLLBACK;

-- 4) SIN RED VIAL: debe fallar (probar con claims de super_admin) ------
-- BEGIN;
-- SELECT set_config('request.jwt.claims',
--   json_build_object('sub', (SELECT id FROM public.profiles WHERE role='super_admin' LIMIT 1), 'role','authenticated')::text, true);
-- SELECT public.admin_set_city_distance_fare(
--   (SELECT id FROM public.zones WHERE name='Socopó'), 'moto_basica', 4, 0.75);
-- -- => ERROR: Esta ciudad aun no tiene la red vial cargada...
-- ROLLBACK;
