-- ============================================================
-- BUNRIDER - Migración 146: DISTANCIA (parte 3) — datos para la UI
-- ------------------------------------------------------------
-- 1) get_city_categories(p_zone_id): ahora devuelve también
--    included_km y price_per_km_usd (para que el pasajero vea el estimado
--    por tipo de vehículo con el extra de distancia).
--    OJO: cambian las columnas de salida de una función que retorna
--    TABLE -> hay que DROP + CREATE y volver a dar GRANT (incluido anon,
--    porque el invitado ve precios).
-- 2) get_city_fare_matrix(p_zone_id): ahora devuelve included_km,
--    price_per_km_usd y has_road_network (para avisar en el panel de
--    admin si la ciudad todavía no tiene red vial cargada).
-- 3) Nueva get_route_distance(origin_lat, origin_lng, dest_lat, dest_lng):
--    km de la ruta real (o aproximada) para que la tarjeta del vehículo
--    muestre el estimado. La fuente autoritativa sigue siendo
--    calculate_fare al cotizar / pedir el viaje.
--
-- COSTO: get_route_distance es 1 llamada por selección de destino, con
-- caché en el cliente (ver src/pages/cliente/ClientHome.tsx). No hay
-- llamadas externas.
--
-- ROLLBACK: recrear ambas get_* como en la migración 087 y
--   DROP FUNCTION public.get_route_distance(numeric, numeric, numeric, numeric);
-- ============================================================

-- ============================================================
-- 1. get_city_categories: + included_km / price_per_km_usd
-- ============================================================
DROP FUNCTION IF EXISTS public.get_city_categories(uuid);

CREATE FUNCTION public.get_city_categories(p_zone_id uuid DEFAULT NULL)
RETURNS TABLE(
  id uuid,
  name text,
  display_name text,
  base_fare_usd numeric,
  max_passengers integer,
  description text,
  icon text,
  is_active boolean,
  created_at timestamptz,
  included_km numeric,
  price_per_km_usd numeric
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT c.id,
         c.name::text,
         c.display_name,
         COALESCE(cf.base_fare_usd, c.base_fare_usd),
         c.max_passengers,
         c.description,
         c.icon,
         c.is_active,
         c.created_at,
         COALESCE(cf.included_km, 4),
         COALESCE(cf.price_per_km_usd, 0)
  FROM public.vehicle_categories c
  LEFT JOIN public.city_fares cf
    ON cf.zone_id = p_zone_id
   AND cf.category = c.name
   AND cf.is_active = TRUE
  WHERE c.is_active = TRUE
  ORDER BY COALESCE(cf.base_fare_usd, c.base_fare_usd);
$$;

GRANT EXECUTE ON FUNCTION public.get_city_categories(uuid) TO anon, authenticated, service_role;

-- ============================================================
-- 2. get_city_fare_matrix: + included_km / price_per_km_usd / red vial
-- ============================================================
DROP FUNCTION IF EXISTS public.get_city_fare_matrix(uuid);

CREATE FUNCTION public.get_city_fare_matrix(p_zone_id uuid)
RETURNS TABLE(
  category text,
  display_name text,
  global_fare numeric,
  override_fare numeric,
  effective_fare numeric,
  is_override boolean,
  included_km numeric,
  price_per_km_usd numeric,
  has_road_network boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_role public.user_role;
  v_zone uuid := p_zone_id;
  v_has_network boolean;
BEGIN
  SELECT role INTO v_role FROM public.profiles WHERE id = v_uid;
  IF v_role = 'encargado' THEN
    v_zone := public.caller_zone_id();
  ELSIF v_role IS DISTINCT FROM 'super_admin' THEN
    RAISE EXCEPTION 'No autorizado';
  END IF;

  v_has_network := EXISTS (SELECT 1 FROM public.osm_ways w WHERE w.zone_id = v_zone);

  RETURN QUERY
  SELECT c.name::text,
         c.display_name,
         c.base_fare_usd,
         cf.base_fare_usd,
         COALESCE(cf.base_fare_usd, c.base_fare_usd),
         (cf.base_fare_usd IS NOT NULL),
         COALESCE(cf.included_km, 4),
         COALESCE(cf.price_per_km_usd, 0),
         v_has_network
  FROM public.vehicle_categories c
  LEFT JOIN public.city_fares cf
    ON cf.zone_id = v_zone
   AND cf.category = c.name
   AND cf.is_active = TRUE
  WHERE c.is_active = TRUE
  ORDER BY c.base_fare_usd;
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_city_fare_matrix(uuid) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.get_city_fare_matrix(uuid) FROM anon;

-- ============================================================
-- 3. get_route_distance: km de la ruta para el estimado del pasajero
-- ============================================================
-- Devuelve { distance_km, source }:
--   source = 'route'           -> ruta real por carretera (pgRouting)
--   source = 'fallback'        -> aproximación (recta x 1.20); NO se cobra extra
--   source = 'out_of_coverage' -> origen o destino fuera de la cobertura
--   source = 'invalid'         -> faltan coordenadas
CREATE OR REPLACE FUNCTION public.get_route_distance(
  p_origin_lat numeric,
  p_origin_lng numeric,
  p_dest_lat numeric,
  p_dest_lng numeric
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_zone RECORD;
  v_result jsonb;
BEGIN
  IF p_origin_lat IS NULL OR p_origin_lng IS NULL
     OR p_dest_lat IS NULL OR p_dest_lng IS NULL THEN
    RETURN jsonb_build_object('distance_km', NULL, 'source', 'invalid');
  END IF;

  SELECT z.id, z.polygon INTO v_zone
  FROM public.zones z
  WHERE z.zone_type = 'cobertura_general'
    AND z.is_active = TRUE
    AND ST_Covers(z.polygon, ST_SetSRID(ST_MakePoint(p_origin_lng, p_origin_lat), 4326))
  LIMIT 1;

  IF v_zone.id IS NULL
     OR NOT ST_Covers(v_zone.polygon, ST_SetSRID(ST_MakePoint(p_dest_lng, p_dest_lat), 4326)) THEN
    RETURN jsonb_build_object('distance_km', NULL, 'source', 'out_of_coverage');
  END IF;

  v_result := public._distance_km(p_origin_lat, p_origin_lng, p_dest_lat, p_dest_lng, v_zone.id);

  RETURN COALESCE(
    v_result,
    jsonb_build_object('distance_km', NULL, 'source', 'fallback')
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_route_distance(numeric, numeric, numeric, numeric)
  TO anon, authenticated, service_role;

-- ============================================================
-- 4. Verificación
-- ============================================================
SELECT 'get_city_categories devuelve included_km' AS comprobacion,
       (SELECT pg_get_functiondef(p.oid) LIKE '%included_km%'
          FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.proname = 'get_city_categories')::text AS valor
UNION ALL
SELECT 'get_city_fare_matrix devuelve has_road_network',
       (SELECT pg_get_functiondef(p.oid) LIKE '%has_road_network%'
          FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.proname = 'get_city_fare_matrix')::text
UNION ALL
SELECT 'get_route_distance ejecutable por anon',
       (SELECT has_function_privilege('anon',
          'public.get_route_distance(numeric, numeric, numeric, numeric)', 'EXECUTE'))::text
UNION ALL
SELECT 'get_route_distance responde (fallback sin red)',
       (public.get_route_distance(8.1886270, -70.8441521, 8.2257854, -70.8130116)->>'source')::text
UNION ALL
SELECT 'get_city_categories ejecutable por anon',
       (SELECT has_function_privilege('anon', 'public.get_city_categories(uuid)', 'EXECUTE'))::text;
