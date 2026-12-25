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
       (SELECT count(*) FROM public.osm_ways w WHERE w.zone_id = z.id) AS vias_osm,
       (SELECT count(*) FROM public.osm_ways_noded w WHERE w.zone_id = z.id) AS tramos_nodeados,
       to_regclass('public.osm_ways_noded_vertices_pgr') IS NOT NULL AS hay_tabla_nodos,
       (SELECT count(*) FROM public.barrios b WHERE b.zone_id = z.id AND b.is_active) AS barrios,
       (SELECT count(*) FROM public.city_fares cf WHERE cf.zone_id = z.id) AS filas_tarifa
FROM public.zones z
WHERE z.zone_type = 'cobertura_general'
ORDER BY z.name;

-- Conectividad de la red (debe dar 1 componente conexa; si no, hay pedazos aislados)
SELECT 'componentes conexas de la red' AS control,
       (SELECT count(DISTINCT component) FROM pgr_connectedComponents(
          format($w$SELECT id, source, target, cost, reverse_cost FROM public.osm_ways_noded WHERE zone_id = %L$w$,
                 (SELECT id FROM public.zones WHERE name = 'Socopó'))
       )) AS valor;

-- Configuración de distancia de Socopó
SELECT cf.category, cf.base_fare_usd, cf.included_km, cf.price_per_km_usd, cf.is_active
FROM public.city_fares cf
JOIN public.zones z ON z.id = cf.zone_id
WHERE z.name = 'Socopó'
ORDER BY cf.category;

-- 3) PRUEBA CON DATOS REALES (solo lectura) ---------------------------
-- Con la red de Socopó cargada debe salir `source: route`. Si sale
-- `fallback`, la red no está cargada (o el punto quedó lejos de la red).
SELECT 'RS-543725 a La Esmeralda (Google 11.3 -> esperado 11.35, source route)' AS caso,
       public.get_route_distance(8.2449960, -70.7977910, 8.1725552, -70.8599649)::text AS resultado
UNION ALL
SELECT 'RS-065046 ruta (OSRM 6.21 -> esperado ~5.96, source route)',
       public.get_route_distance(8.1886270, -70.8441521, 8.2257854, -70.8130116)::text
UNION ALL
SELECT 'Centro -> Santa Rosa moto (1.8 km < 4 km => extra 0, total 1.50)',
       jsonb_build_object('km', f->>'distance_km', 'source', f->>'distance_source',
                          'extra', f->>'distance_extra_usd', 'total', f->>'total_fare')::text
FROM (SELECT public.calculate_fare(8.2347189, -70.8182177, 8.2342820, -70.8061410, 'moto_basica') AS f) x
UNION ALL
SELECT 'RS-543725 moto_basica (esperado extra 3.75)',
       jsonb_build_object('km', f->>'distance_km', 'source', f->>'distance_source',
                          'extra', f->>'distance_extra_usd', 'total', f->>'total_fare')::text
FROM (SELECT public.calculate_fare(8.2449960, -70.7977910, 8.1725552, -70.8599649, 'moto_basica') AS f) x
UNION ALL
SELECT 'RS-065046 moto_basica (esperado extra 1.00)',
       jsonb_build_object('km', f->>'distance_km', 'source', f->>'distance_source',
                          'extra', f->>'distance_extra_usd', 'total', f->>'total_fare')::text
FROM (SELECT public.calculate_fare(8.1886270, -70.8441521, 8.2257854, -70.8130116, 'moto_basica') AS f) x
UNION ALL
SELECT 'RS-065046 carro (0 $/km => extra 0)',
       jsonb_build_object('km', f->>'distance_km', 'precio_km', f->>'price_per_km_usd',
                          'extra', f->>'distance_extra_usd', 'total', f->>'total_fare')::text
FROM (SELECT public.calculate_fare(8.1886270, -70.8441521, 8.2257854, -70.8130116, 'carro') AS f) x;

-- 4) SIN RED VIAL: la RPC de configuración debe fallar ----------------
-- (probar con claims de super_admin; hoy Socopó YA tiene red, así que
--  esto aplica a una ciudad sin red, p.ej. Mérida)
-- BEGIN;
-- SELECT set_config('request.jwt.claims',
--   json_build_object('sub', (SELECT id FROM public.profiles WHERE role='super_admin' LIMIT 1), 'role','authenticated')::text, true);
-- SELECT public.admin_set_city_distance_fare(
--   (SELECT id FROM public.zones WHERE name='Mérida'), 'moto_basica', 4, 0.75);
-- -- => ERROR: Esta ciudad aun no tiene la red vial cargada...
-- ROLLBACK;
