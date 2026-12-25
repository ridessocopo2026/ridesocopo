-- ============================================================
-- BUNRIDER - Migración 149: RUTA CON NODOS VIRTUALES (pgr_withPointsCost)
-- ------------------------------------------------------------
-- Problema detectado con el viaje RS-543725 (25/12/2026):
--   El destino (La Esmeralda, 8.1725552 -70.8599649) cae a 127 m de la
--   Carretera Nacional Barinas-San Cristobal, pero esa via es UN SOLO
--   tramo de 30,6 km (sin cruces intermedios): sus dos nodos del grafo
--   estan a 1.896 m y 27 km del punto. _distance_km "encajaba" el
--   destino al NODO mas cercano -> la ruta terminaba 1,9 km antes y
--   devolvia 9.02 km cuando la ruta real es ~11.35 km (Google: 11.3).
--
-- Solucion: nodos virtuales. En vez de ir a un extremo de la via, se
-- proyecta cada punto SOBRE su via (ST_LineLocatePoint -> fraccion) y
-- se usa pgr_withPointsCost, que parte la via en ese punto y cobra el
-- tramo exacto recorrido. Es lo mismo que hacen Google/OSRM.
--
-- Resultados verificados antes de aplicar:
--   RS-543725 -> 11.35 km (Google 11.3)   [antes 9.02]
--   RS-065046 ->  5.96 km (OSRM 6.21)     [antes 5.89]
--
-- Mismo contrato de salida ({distance_km, source}) y mismo fallback:
-- calculate_fare, get_route_distance y request_ride* NO cambian.
--
-- Detalle tecnico: en pgr_withPointsCost los pid de puntos se pasan en
-- NEGATIVO (-1, -2) y la columna `side` debe ser CHAR ('b'::char).
--
-- ROLLBACK: recrear _distance_km con la version de la migración 148.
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
  v_edge_o bigint;
  v_edge_d bigint;
  v_frac_o double precision;
  v_frac_d double precision;
  v_off_o numeric;
  v_off_d numeric;
  v_edges_sql text;
  v_points_sql text;
  v_route_km numeric;
  v_straight_km numeric;
BEGIN
  IF p_zone_id IS NULL THEN
    RETURN NULL;
  END IF;

  -- Sin red nodeada para esta ciudad => no hay nada que rutear
  IF to_regclass('public.osm_ways_noded_vertices_pgr') IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.osm_ways_noded w WHERE w.zone_id = p_zone_id) THEN

    -- Via mas cercana al ORIGEN + proyeccion sobre ella
    SELECT w.id,
           ST_LineLocatePoint(w.the_geom, ST_SetSRID(ST_MakePoint(p_origin_lng, p_origin_lat), 4326)),
           ST_Distance(w.the_geom::geography,
                       ST_SetSRID(ST_MakePoint(p_origin_lng, p_origin_lat), 4326)::geography)
      INTO v_edge_o, v_frac_o, v_off_o
    FROM public.osm_ways_noded w
    WHERE w.zone_id = p_zone_id
    ORDER BY w.the_geom <-> ST_SetSRID(ST_MakePoint(p_origin_lng, p_origin_lat), 4326)
    LIMIT 1;

    -- Via mas cercana al DESTINO + proyeccion sobre ella
    SELECT w.id,
           ST_LineLocatePoint(w.the_geom, ST_SetSRID(ST_MakePoint(p_dest_lng, p_dest_lat), 4326)),
           ST_Distance(w.the_geom::geography,
                       ST_SetSRID(ST_MakePoint(p_dest_lng, p_dest_lat), 4326)::geography)
      INTO v_edge_d, v_frac_d, v_off_d
    FROM public.osm_ways_noded w
    WHERE w.zone_id = p_zone_id
    ORDER BY w.the_geom <-> ST_SetSRID(ST_MakePoint(p_dest_lng, p_dest_lat), 4326)
    LIMIT 1;

    IF v_edge_o IS NOT NULL
       AND v_edge_d IS NOT NULL
       AND v_off_o <= c_max_snap_m
       AND v_off_d <= c_max_snap_m THEN

      -- La fraccion debe quedar estrictamente dentro de (0,1): si el punto
      -- cae justo sobre un vertice, se usa un valor casi en el extremo
      -- (el error es de centimetros y evita casos borde de pgRouting).
      v_frac_o := LEAST(GREATEST(v_frac_o, 0.000001), 0.999999);
      v_frac_d := LEAST(GREATEST(v_frac_d, 0.000001), 0.999999);

      v_edges_sql := format(
        'SELECT id, source, target, cost, reverse_cost FROM public.osm_ways_noded WHERE zone_id = %L',
        p_zone_id
      );

      -- pid 1 = origen, pid 2 = destino (se invocan como -1 y -2)
      v_points_sql := format(
        $p$SELECT 1 AS pid, %s AS edge_id, %s AS fraction, 'b'::char AS side
           UNION ALL
           SELECT 2, %s, %s, 'b'::char$p$,
        v_edge_o, v_frac_o, v_edge_d, v_frac_d
      );

      SELECT MAX(d.agg_cost)
        INTO v_route_km
      FROM public.pgr_withPointsCost(v_edges_sql, v_points_sql, -1, -2, true, 'b') AS d;

      IF v_route_km IS NOT NULL AND v_route_km > 0 THEN
        RETURN jsonb_build_object('distance_km', ROUND(v_route_km::numeric, 2), 'source', 'route');
      END IF;
    END IF;
  END IF;

  -- Sin red, sin camino o punto lejos de la red: aproximacion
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
SELECT '_distance_km usa pgr_withPointsCost' AS comprobacion,
       (SELECT pg_get_functiondef(p.oid) LIKE '%pgr_withPointsCost%'
          FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.proname = '_distance_km')::text AS valor;
