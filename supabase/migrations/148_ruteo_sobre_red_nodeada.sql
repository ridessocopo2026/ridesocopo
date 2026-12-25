-- ============================================================
-- BUNRIDER - Migración 148: RUTEO SOBRE RED NODEADA (pgr_nodeNetwork)
-- ------------------------------------------------------------
-- Problema detectado al importar la red de Socopó (25/12/2026):
--   pgr_createTopology solo conecta los EXTREMOS de cada vía. En OSM
--   muchos cruces caen a MITAD de una vía (el otro camino termina en un
--   punto intermedio), así que el grafo quedaba partido en 397 componentes
--   y ninguna ruta se encontraba -> todo caía a `fallback` (sin cobro).
--
-- Solución: nodear la red con pgr_nodeNetwork (parte cada vía en los
-- cruces) y rutear sobre `public.osm_ways_noded`:
--   - osm_ways        -> calles OSM tal cual se descargaron (fuente)
--   - osm_ways_noded  -> tramos partidos en cruces + zone_id/cost calculados
--   - osm_ways_noded_vertices_pgr -> nodos de la red nodeada
-- Resultado en Socopó: 745 vías -> 2906 tramos, 1823 nodos, 1 sola
-- componente conexa.
--
-- El import (scripts/import-osm-red-vial.mjs) es quien crea/rellena la
-- red nodeada; aquí solo se apunta _distance_km a ella y se re-verifica.
--
-- ROLLBACK: recrear _distance_km con la versión de la migración 145.
-- ============================================================

CREATE OR REPLACE FUNCTION public._distance_km(
  p_origin_lat numeric,
  p_origin_lng numeric,
  p_dest_lat numeric,
  p_dest_lng numeric,
  p_zone_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  c_fallback_factor CONSTANT numeric := 1.20;  -- ver migracion 144
  c_max_snap_m CONSTANT numeric := 500;
  v_start bigint;
  v_end bigint;
  v_off_start numeric;
  v_off_end numeric;
  v_route_km numeric;
  v_straight_km numeric;
BEGIN
  IF p_zone_id IS NULL THEN
    RETURN NULL;
  END IF;

  -- Sin red nodeada para esta ciudad => no hay nada que rutear
  IF to_regclass('public.osm_ways_noded_vertices_pgr') IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.osm_ways_noded w WHERE w.zone_id = p_zone_id) THEN

    SELECT (SELECT v.id
              FROM public.osm_ways_noded_vertices_pgr v
             WHERE v.id IN (w.source, w.target)
             ORDER BY v.the_geom <-> ST_SetSRID(ST_MakePoint(p_origin_lng, p_origin_lat), 4326)
             LIMIT 1),
           ST_Distance(
             w.the_geom::geography,
             ST_SetSRID(ST_MakePoint(p_origin_lng, p_origin_lat), 4326)::geography
           )
      INTO v_start, v_off_start
    FROM public.osm_ways_noded w
    WHERE w.zone_id = p_zone_id
    ORDER BY w.the_geom <-> ST_SetSRID(ST_MakePoint(p_origin_lng, p_origin_lat), 4326)
    LIMIT 1;

    SELECT (SELECT v.id
              FROM public.osm_ways_noded_vertices_pgr v
             WHERE v.id IN (w.source, w.target)
             ORDER BY v.the_geom <-> ST_SetSRID(ST_MakePoint(p_dest_lng, p_dest_lat), 4326)
             LIMIT 1),
           ST_Distance(
             w.the_geom::geography,
             ST_SetSRID(ST_MakePoint(p_dest_lng, p_dest_lat), 4326)::geography
           )
      INTO v_end, v_off_end
    FROM public.osm_ways_noded w
    WHERE w.zone_id = p_zone_id
    ORDER BY w.the_geom <-> ST_SetSRID(ST_MakePoint(p_dest_lng, p_dest_lat), 4326)
    LIMIT 1;

    IF v_start IS NOT NULL
       AND v_end IS NOT NULL
       AND v_off_start <= c_max_snap_m
       AND v_off_end <= c_max_snap_m THEN

      IF v_start = v_end THEN
        RETURN jsonb_build_object('distance_km', 0.00, 'source', 'route');
      END IF;

      SELECT d.agg_cost
        INTO v_route_km
      FROM public.pgr_dijkstraCost(
        format(
          'SELECT id, source, target, cost, reverse_cost FROM public.osm_ways_noded WHERE zone_id = %L',
          p_zone_id
        ),
        v_start,
        v_end,
        true
      ) AS d;

      IF v_route_km IS NOT NULL AND v_route_km > 0 THEN
        RETURN jsonb_build_object('distance_km', ROUND(v_route_km::numeric, 2), 'source', 'route');
      END IF;
    END IF;
  END IF;

  -- Sin red, sin camino o punto lejos de la red: aproximación
  v_straight_km := ROUND((ST_Distance(
      ST_SetSRID(ST_MakePoint(p_origin_lng, p_origin_lat), 4326)::geography,
      ST_SetSRID(ST_MakePoint(p_dest_lng, p_dest_lat), 4326)::geography
    ) / 1000)::numeric, 2);

  RETURN jsonb_build_object(
    'distance_km', ROUND(v_straight_km * c_fallback_factor, 2),
    'source', 'fallback'
  );
END;
$$;

REVOKE ALL ON FUNCTION public._distance_km(numeric, numeric, numeric, numeric, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public._distance_km(numeric, numeric, numeric, numeric, uuid) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public._distance_km(numeric, numeric, numeric, numeric, uuid) TO service_role;

-- Verificación
SELECT '_distance_km usa la red nodeada' AS comprobacion,
       (SELECT pg_get_functiondef(p.oid) LIKE '%osm_ways_noded%'
          FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.proname = '_distance_km')::text AS valor;
