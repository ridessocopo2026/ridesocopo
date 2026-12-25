-- ============================================================
-- BUNRIDER - Migración 144: COBRO POR DISTANCIA (parte 1: cálculo)
-- ------------------------------------------------------------
-- Regla de negocio:
--   total = base + recargo_origen + recargo_destino + extra_distancia
--   extra  = CEIL( (km_recorrido - km_incluidos) * $/km  / 0.25 ) * 0.25
--            (redondeo hacia ARRIBA a múltiplos de 0.25; 0 si no supera
--             los km incluidos)
--   El cupón se sigue aplicando DESPUÉS, sobre ese total (igual que hoy).
--
-- 1) city_fares: base_fare_usd pasa a NULLABLE (NULL = usa la base global)
--    y se agregan included_km (default 4) y price_per_km_usd (default 0).
--    Así "restaurar al precio global" deja de borrar la config de distancia.
-- 2) rides: distance_km (NULL en viajes viejos) y distance_charge_usd.
-- 3) _distance_km(): distancia real por carretera con pgRouting
--    (pgr_dijkstraCost sobre la red de la ciudad). Si la ciudad no tiene
--    red vial o el punto está a >500 m de la red, devuelve una
--    aproximación (recta × 1.20, calibrada con RS-065046: OSRM 6.21 km
--    vs recta 5.35 km = 1.16) marcada como source = 'fallback'.
-- 4) calculate_fare(): agrega distance_km, distance_extra_usd,
--    included_km, price_per_km_usd y distance_source al JSON.
--    IMPORTANTE: el extra SOLO se cobra cuando hay ruta real
--    (source = 'route'). Sin red vial NO se cobra por distancia.
--
-- COSTO: 0 peticiones externas. pgr_dijkstraCost sobre el grafo de una
-- ciudad (filtrado por zone_id) es del orden de milisegundos.
--
-- ROLLBACK: recrear calculate_fare de la migración 121 y
--   ALTER TABLE public.rides DROP COLUMN IF EXISTS distance_km, DROP COLUMN IF EXISTS distance_charge_usd;
--   ALTER TABLE public.city_fares DROP COLUMN IF EXISTS included_km, DROP COLUMN IF EXISTS price_per_km_usd;
-- ============================================================

-- ============================================================
-- 1. city_fares: base nullable + km incluidos + $/km
-- ============================================================
ALTER TABLE public.city_fares ALTER COLUMN base_fare_usd DROP NOT NULL;

ALTER TABLE public.city_fares
  ADD COLUMN IF NOT EXISTS included_km numeric NOT NULL DEFAULT 4,
  ADD COLUMN IF NOT EXISTS price_per_km_usd numeric NOT NULL DEFAULT 0;

COMMENT ON COLUMN public.city_fares.base_fare_usd IS
  'Tarifa base de la ciudad. NULL = usar la base global de vehicle_categories.';
COMMENT ON COLUMN public.city_fares.included_km IS
  'Km incluidos en la tarifa base (el extra empieza a correr al superarlos).';
COMMENT ON COLUMN public.city_fares.price_per_km_usd IS
  'Precio por km extra (0 = no se cobra extra por distancia en esta categoria).';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'city_fares_included_km_check') THEN
    ALTER TABLE public.city_fares
      ADD CONSTRAINT city_fares_included_km_check CHECK (included_km >= 0 AND included_km <= 100);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'city_fares_price_per_km_check') THEN
    ALTER TABLE public.city_fares
      ADD CONSTRAINT city_fares_price_per_km_check CHECK (price_per_km_usd >= 0 AND price_per_km_usd <= 100);
  END IF;
END $$;

-- Seed Socopó: 4 km incluidos en todas (ya es el default) y 0.50 $/km en
-- moto_basica. Solo si sigue en 0: re-ejecutar no pisa cambios del admin.
UPDATE public.city_fares cf
   SET price_per_km_usd = 0.50,
       updated_at = NOW()
  FROM public.zones z
 WHERE z.id = cf.zone_id
   AND z.name = 'Socopó'
   AND cf.category = 'moto_basica'
   AND cf.price_per_km_usd = 0;

-- ============================================================
-- 2. rides: distancia y cobro congelados al pedir el viaje
-- ============================================================
ALTER TABLE public.rides
  ADD COLUMN IF NOT EXISTS distance_km numeric(6,2),
  ADD COLUMN IF NOT EXISTS distance_charge_usd numeric(10,2) NOT NULL DEFAULT 0;

COMMENT ON COLUMN public.rides.distance_km IS
  'Distancia usada para cobrar el viaje (km por carretera, o aproximada si no habia red vial). NULL en viajes anteriores a la migracion 144.';
COMMENT ON COLUMN public.rides.distance_charge_usd IS
  'Extra cobrado por distancia (ya incluido en total_fare_usd / final_fare_usd).';

-- ============================================================
-- 3. _distance_km(): distancia real por carretera (pgRouting)
-- ============================================================
-- Uso interno (calculate_fare / get_route_distance). NO se expone a la app.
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
  -- Recta × 1.20: calibrado con el viaje real RS-065046 (recta 5.35 km,
  -- ruta OSRM 6.21 km => factor 1.16). Solo se usa para MOSTRAR una
  -- aproximación; calculate_fare NO cobra extra cuando cae en fallback.
  c_fallback_factor CONSTANT numeric := 1.20;
  -- Más lejos que esto de la red vial = ese punto no es "ruteable".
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

  -- Nodo del grafo más cercano al ORIGEN: primero la vía más cercana de la
  -- ciudad (índice GIST osm_ways_geom_gix) y de sus dos extremos el más
  -- próximo al punto.
  SELECT (SELECT v.id
            FROM public.osm_ways_vertices_pgr v
           WHERE v.id IN (w.source, w.target)
           ORDER BY v.the_geom <-> ST_SetSRID(ST_MakePoint(p_origin_lng, p_origin_lat), 4326)
           LIMIT 1),
         ST_Distance(
           w.the_geom::geography,
           ST_SetSRID(ST_MakePoint(p_origin_lng, p_origin_lat), 4326)::geography
         )
    INTO v_start, v_off_start
  FROM public.osm_ways w
  WHERE w.zone_id = p_zone_id
  ORDER BY w.the_geom <-> ST_SetSRID(ST_MakePoint(p_origin_lng, p_origin_lat), 4326)
  LIMIT 1;

  -- Lo mismo para el DESTINO
  SELECT (SELECT v.id
            FROM public.osm_ways_vertices_pgr v
           WHERE v.id IN (w.source, w.target)
           ORDER BY v.the_geom <-> ST_SetSRID(ST_MakePoint(p_dest_lng, p_dest_lat), 4326)
           LIMIT 1),
         ST_Distance(
           w.the_geom::geography,
           ST_SetSRID(ST_MakePoint(p_dest_lng, p_dest_lat), 4326)::geography
         )
    INTO v_end, v_off_end
  FROM public.osm_ways w
  WHERE w.zone_id = p_zone_id
  ORDER BY w.the_geom <-> ST_SetSRID(ST_MakePoint(p_dest_lng, p_dest_lat), 4326)
  LIMIT 1;

  -- Camino real por carretera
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
        'SELECT id, source, target, cost, reverse_cost FROM public.osm_ways WHERE zone_id = %L',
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

  -- Sin red vial, sin camino o punto lejos de la red: aproximación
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

-- ============================================================
-- 4. calculate_fare(): + distancia real por carretera
-- ============================================================
CREATE OR REPLACE FUNCTION public.calculate_fare(
  p_origin_lat NUMERIC,
  p_origin_lng NUMERIC,
  p_dest_lat NUMERIC,
  p_dest_lng NUMERIC,
  p_category vehicle_category,
  p_coupon_code TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_base_fare NUMERIC;
  v_origin_surcharge NUMERIC := 0.00;
  v_origin_barrio_id UUID;
  v_origin_barrio_name TEXT;
  v_dest_surcharge NUMERIC := 0.00;
  v_dest_barrio_id UUID;
  v_dest_barrio_name TEXT;
  v_included_km NUMERIC := 4.00;
  v_price_per_km NUMERIC := 0.00;
  v_dist JSONB;
  v_distance_km NUMERIC := 0.00;
  v_distance_source TEXT := 'fallback';
  v_distance_extra NUMERIC := 0.00;
  v_total NUMERIC;
  v_discount NUMERIC := 0.00;
  v_final NUMERIC;
  v_coupon_result JSONB;
  v_coupon_id UUID;
  v_coupon_reason TEXT;
  v_coupon_message TEXT;
  v_zone RECORD;
BEGIN
  -- 1. Ciudad de cobertura que contiene el ORIGEN
  SELECT z.id, z.name, z.polygon INTO v_zone
  FROM zones z
  WHERE z.zone_type = 'cobertura_general'
    AND z.is_active = TRUE
    AND ST_Covers(z.polygon, ST_SetSRID(ST_MakePoint(p_origin_lng, p_origin_lat), 4326))
  LIMIT 1;

  IF v_zone.id IS NULL THEN
    RAISE EXCEPTION 'Tu ubicacion esta fuera del area de cobertura de la app';
  END IF;

  -- 2. El DESTINO tambien debe estar dentro de la cobertura
  IF NOT ST_Covers(v_zone.polygon, ST_SetSRID(ST_MakePoint(p_dest_lng, p_dest_lat), 4326)) THEN
    RAISE EXCEPTION 'El destino esta fuera del area de cobertura de la app';
  END IF;

  -- 3. Precio base (y config de distancia): override por ciudad o global
  SELECT COALESCE(cf.base_fare_usd, c.base_fare_usd),
         COALESCE(cf.included_km, 4),
         COALESCE(cf.price_per_km_usd, 0)
  INTO v_base_fare, v_included_km, v_price_per_km
  FROM vehicle_categories c
  LEFT JOIN city_fares cf
    ON cf.zone_id = v_zone.id
   AND cf.category = c.name
   AND cf.is_active = TRUE
  WHERE c.name = p_category;

  IF v_base_fare IS NULL THEN
    RAISE EXCEPTION 'Categoria de vehiculo no valida';
  END IF;

  -- 4. Barrio/sector de ORIGEN (el mas cercano dentro de la ciudad)
  SELECT b.id, b.name
  INTO v_origin_barrio_id, v_origin_barrio_name
  FROM barrios b
  WHERE b.is_active = TRUE
    AND b.zone_id = v_zone.id
    AND b.lat IS NOT NULL
    AND b.lng IS NOT NULL
  ORDER BY ST_Distance(
    ST_SetSRID(ST_MakePoint(b.lng, b.lat), 4326)::geography,
    ST_SetSRID(ST_MakePoint(p_origin_lng, p_origin_lat), 4326)::geography
  )
  LIMIT 1;

  IF v_origin_barrio_id IS NOT NULL THEN
    SELECT v.surcharge_usd INTO v_origin_surcharge
    FROM public.v_barrio_surcharges v
    WHERE v.barrio_id = v_origin_barrio_id
      AND v.category = p_category;
    v_origin_surcharge := COALESCE(v_origin_surcharge, 0.00);
  ELSE
    v_origin_surcharge := 0.00;
    v_origin_barrio_name := 'No especificado';
  END IF;

  -- 5. Barrio/sector de DESTINO (el mas cercano dentro de la ciudad)
  SELECT b.id, b.name
  INTO v_dest_barrio_id, v_dest_barrio_name
  FROM barrios b
  WHERE b.is_active = TRUE
    AND b.zone_id = v_zone.id
    AND b.lat IS NOT NULL
    AND b.lng IS NOT NULL
  ORDER BY ST_Distance(
    ST_SetSRID(ST_MakePoint(b.lng, b.lat), 4326)::geography,
    ST_SetSRID(ST_MakePoint(p_dest_lng, p_dest_lat), 4326)::geography
  )
  LIMIT 1;

  IF v_dest_barrio_id IS NOT NULL THEN
    SELECT v.surcharge_usd INTO v_dest_surcharge
    FROM public.v_barrio_surcharges v
    WHERE v.barrio_id = v_dest_barrio_id
      AND v.category = p_category;
    v_dest_surcharge := COALESCE(v_dest_surcharge, 0.00);
  ELSE
    v_dest_surcharge := 0.00;
    v_dest_barrio_name := 'No especificado';
  END IF;

  -- 5-bis. Distancia real por carretera (pgRouting) o aproximada
  v_dist := public._distance_km(p_origin_lat, p_origin_lng, p_dest_lat, p_dest_lng, v_zone.id);
  v_distance_km := COALESCE((v_dist->>'distance_km')::NUMERIC, 0.00);
  v_distance_source := COALESCE(v_dist->>'source', 'fallback');

  -- El extra SOLO se cobra con ruta real. Sin red vial cargada (o con un
  -- punto lejos de la red) no se inventa un cobro: extra = 0.
  IF v_distance_source = 'route' THEN
    v_distance_extra := ROUND(
      CEIL(GREATEST(0, v_distance_km - v_included_km) * v_price_per_km / 0.25) * 0.25,
      2
    );
  ELSE
    v_distance_extra := 0.00;
  END IF;

  v_total := v_base_fare + v_origin_surcharge + v_dest_surcharge + v_distance_extra;

  -- 6. Cupon: validacion completa server-side. NO consume aqui.
  IF p_coupon_code IS NOT NULL AND TRIM(p_coupon_code) <> '' THEN
    v_coupon_result := public.apply_coupon(p_coupon_code, v_total);
    v_coupon_reason := v_coupon_result->>'reason';
    v_coupon_message := v_coupon_result->>'message';
    IF COALESCE((v_coupon_result->>'valid')::boolean, FALSE) THEN
      v_discount := COALESCE((v_coupon_result->>'discount')::NUMERIC, 0.00);
      v_coupon_id := (v_coupon_result->>'coupon_id')::UUID;
    END IF;
  END IF;

  v_final := GREATEST(v_total - v_discount, 0.00);

  RETURN jsonb_build_object(
    'base_fare', v_base_fare,
    'origin_surcharge', v_origin_surcharge,
    'origin_barrio_id', v_origin_barrio_id,
    'origin_barrio_name', v_origin_barrio_name,
    'destination_surcharge', v_dest_surcharge,
    'destination_barrio_id', v_dest_barrio_id,
    'destination_barrio_name', v_dest_barrio_name,
    'total_fare', v_total,
    'discount', v_discount,
    'final_fare', v_final,
    'in_coverage', TRUE,
    'origin_zone_id', v_zone.id,
    'origin_zone_name', v_zone.name,
    'destination_zone_id', v_zone.id,
    'destination_zone_name', v_zone.name,
    'coupon_id', v_coupon_id,
    'coupon_code', CASE WHEN v_coupon_id IS NOT NULL THEN UPPER(BTRIM(p_coupon_code)) ELSE NULL END,
    'coupon_reason', v_coupon_reason,
    'coupon_message', v_coupon_message,
    -- Distancia (migracion 144). distance_source = 'route' (ruta real) o
    -- 'fallback' (aproximada; en ese caso distance_extra_usd siempre es 0).
    'distance_km', v_distance_km,
    'distance_extra_usd', v_distance_extra,
    'included_km', v_included_km,
    'price_per_km_usd', v_price_per_km,
    'distance_source', v_distance_source
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.calculate_fare(NUMERIC, NUMERIC, NUMERIC, NUMERIC, public.vehicle_category, TEXT) TO anon, authenticated, service_role;

-- ============================================================
-- 5. Verificación
-- ============================================================
SELECT 'city_fares.base_fare_usd nullable' AS comprobacion,
       (SELECT is_nullable = 'YES' FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'city_fares'
           AND column_name = 'base_fare_usd')::text AS valor
UNION ALL
SELECT 'city_fares.included_km / price_per_km_usd',
       (SELECT count(*) = 2 FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'city_fares'
           AND column_name IN ('included_km', 'price_per_km_usd'))::text
UNION ALL
SELECT 'rides.distance_km / distance_charge_usd',
       (SELECT count(*) = 2 FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'rides'
           AND column_name IN ('distance_km', 'distance_charge_usd'))::text
UNION ALL
SELECT 'calculate_fare devuelve distance_extra_usd',
       (SELECT pg_get_functiondef(p.oid) LIKE '%distance_extra_usd%'
          FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.proname = 'calculate_fare')::text
UNION ALL
SELECT 'seed Socopó moto_basica = 0.50 $/km',
       (SELECT cf.price_per_km_usd = 0.50
          FROM public.city_fares cf JOIN public.zones z ON z.id = cf.zone_id
         WHERE z.name = 'Socopó' AND cf.category = 'moto_basica')::text;
