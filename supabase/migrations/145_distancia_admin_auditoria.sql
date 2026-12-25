-- ============================================================
-- BUNRIDER - Migración 145: DISTANCIA (parte 2) — admin y auditoría
-- ------------------------------------------------------------
-- 1) FIX de _distance_km: si la red vial de la ciudad todavía NO está
--    cargada (tabla de nodos inexistente o sin vías para esa zona), se
--    devuelve la aproximación sin tocar pgRouting. Sin esto, cotizar en
--    una ciudad sin red lanzaba "relation osm_ways_vertices_pgr does not
--    exist" y rompía calculate_fare.
-- 2) Auditoría de tarifas: trigger en city_fares que registra TODO cambio
--    (venga de la RPC o de un UPDATE directo por REST). La acción se toma
--    de la GUC `app.audit_action` que fija la RPC; si no viene, se marca
--    como CITY_FARE_DIRECT_WRITE.
-- 3) admin_set_city_fare: ahora con rate limit, auditoría y semántica
--    nueva de "base global" (NULL en base_fare_usd, sin borrar la config
--    de distancia).
-- 4) Nueva admin_set_city_distance_fare(p_zone_id, p_category,
--    p_included_km, p_price_per_km_usd).
--
-- ROLLBACK: recrear admin_set_city_fare de 087, DROP de
-- admin_set_city_distance_fare, del trigger y de _city_fare_text.
-- ============================================================

-- ============================================================
-- 1. _distance_km(): guard para ciudades sin red vial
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

  -- Sin tabla de nodos o sin vías de esta ciudad => no hay nada que rutear
  IF to_regclass('public.osm_ways_vertices_pgr') IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.osm_ways w WHERE w.zone_id = p_zone_id) THEN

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
-- 2. Auditoría de city_fares (trigger único)
-- ============================================================
-- Resumen legible de una fila de tarifa, para los `details` del log
CREATE OR REPLACE FUNCTION public._city_fare_text(
  p_base numeric,
  p_included_km numeric,
  p_price_per_km numeric,
  p_is_active boolean
)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT format(
    'base %s · %s km incluidos · %s $/km%s',
    COALESCE(to_char(p_base, 'FM999990.00'), 'global'),
    rtrim(to_char(COALESCE(p_included_km, 4), 'FM999990.00'), '.'),
    to_char(COALESCE(p_price_per_km, 0), 'FM999990.00'),
    CASE WHEN p_is_active IS FALSE THEN ' · inactivo' ELSE '' END
  );
$$;

REVOKE ALL ON FUNCTION public._city_fare_text(numeric, numeric, numeric, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION public._city_fare_text(numeric, numeric, numeric, boolean) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public._city_fare_text(numeric, numeric, numeric, boolean) TO service_role;

-- Trigger: ÚNICO escritor de las acciones de tarifa en audit_logs.
--   SET_CITY_FARE             -> la RPC de precio base
--   SET_CITY_DISTANCE_FARE    -> la RPC de km incluidos / $ por km
--   CITY_FARE_DIRECT_WRITE    -> escritura directa a la tabla (REST, SQL)
--   MIGRATION_SEED            -> seed de una migración
-- Evita duplicados: las RPC NO insertan en audit_logs, solo fijan la GUC.
CREATE OR REPLACE FUNCTION public.audit_city_fares_changes()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_action text;
  v_uid uuid := auth.uid();
  v_zone uuid;
  v_cat text;
  v_prev text;
  v_new text;
  v_op text := TG_OP;
BEGIN
  v_action := COALESCE(NULLIF(current_setting('app.audit_action', true), ''), 'CITY_FARE_DIRECT_WRITE');

  IF TG_OP = 'DELETE' THEN
    v_zone := OLD.zone_id;
    v_cat := OLD.category::text;
    v_prev := public._city_fare_text(OLD.base_fare_usd, OLD.included_km, OLD.price_per_km_usd, OLD.is_active);
    v_new := NULL;

  ELSIF TG_OP = 'INSERT' THEN
    v_zone := NEW.zone_id;
    v_cat := NEW.category::text;
    v_prev := NULL;
    v_new := public._city_fare_text(NEW.base_fare_usd, NEW.included_km, NEW.price_per_km_usd, NEW.is_active);

  ELSE
    -- UPDATE sin cambios de negocio (p. ej. solo updated_at): no se audita
    IF OLD.base_fare_usd IS NOT DISTINCT FROM NEW.base_fare_usd
       AND OLD.included_km IS NOT DISTINCT FROM NEW.included_km
       AND OLD.price_per_km_usd IS NOT DISTINCT FROM NEW.price_per_km_usd
       AND OLD.is_active IS NOT DISTINCT FROM NEW.is_active THEN
      RETURN NEW;
    END IF;
    v_zone := NEW.zone_id;
    v_cat := NEW.category::text;
    v_prev := public._city_fare_text(OLD.base_fare_usd, OLD.included_km, OLD.price_per_km_usd, OLD.is_active);
    v_new := public._city_fare_text(NEW.base_fare_usd, NEW.included_km, NEW.price_per_km_usd, NEW.is_active);
  END IF;

  INSERT INTO public.audit_logs (user_id, action, entity_type, entity_id, details)
  VALUES (
    v_uid,
    v_action,
    'zone',
    v_zone,
    jsonb_build_object(
      'category', v_cat,
      'operation', v_op,
      'previous', v_prev,
      'new', v_new
    )
  );

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_audit_city_fares ON public.city_fares;
CREATE TRIGGER trg_audit_city_fares
  AFTER INSERT OR UPDATE OR DELETE ON public.city_fares
  FOR EACH ROW EXECUTE FUNCTION public.audit_city_fares_changes();

-- ============================================================
-- 3. admin_set_city_fare: rate limit + auditoría + base nullable
-- ============================================================
-- Cambios respecto a la 087:
--   - rate limit (30/min)
--   - auditoría vía trigger (acción SET_CITY_FARE)
--   - con p_base_fare_usd NULL ya NO se borra la fila si tiene config de
--     distancia: solo se pone la base en NULL (= usar la global). Se borra
--     únicamente si la fila no aporta nada (base global + 4 km + 0 $/km).
CREATE OR REPLACE FUNCTION public.admin_set_city_fare(
  p_zone_id uuid,
  p_category public.vehicle_category,
  p_base_fare_usd numeric DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_role public.user_role;
  v_zone uuid := p_zone_id;
  v_row public.city_fares%ROWTYPE;
BEGIN
  SELECT role INTO v_role FROM public.profiles WHERE id = v_uid;
  IF v_role = 'encargado' THEN
    v_zone := public.caller_zone_id();
  ELSIF v_role IS DISTINCT FROM 'super_admin' THEN
    RAISE EXCEPTION 'No autorizado';
  END IF;

  IF v_zone IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.zones z
    WHERE z.id = v_zone AND z.zone_type = 'cobertura_general' AND z.is_active = TRUE
  ) THEN
    RAISE EXCEPTION 'Ciudad invalida';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.vehicle_categories c WHERE c.name = p_category AND c.is_active = TRUE
  ) THEN
    RAISE EXCEPTION 'Categoria de vehiculo no valida';
  END IF;

  IF p_base_fare_usd IS NOT NULL AND (p_base_fare_usd < 0 OR p_base_fare_usd > 99999.99) THEN
    RAISE EXCEPTION 'Precio no valido';
  END IF;

  PERFORM public.guard_rate_limit('admin_set_city_fare', 30);

  SELECT * INTO v_row
  FROM public.city_fares
  WHERE zone_id = v_zone AND category = p_category
  FOR UPDATE;

  PERFORM set_config('app.audit_action', 'SET_CITY_FARE', true);

  IF p_base_fare_usd IS NULL THEN
    IF v_row.zone_id IS NULL THEN
      RETURN jsonb_build_object('success', true, 'cleared', true);
    END IF;

    IF COALESCE(v_row.included_km, 4) = 4 AND COALESCE(v_row.price_per_km_usd, 0) = 0 THEN
      DELETE FROM public.city_fares
      WHERE zone_id = v_zone AND category = p_category;
    ELSE
      UPDATE public.city_fares
         SET base_fare_usd = NULL, is_active = TRUE, updated_at = NOW()
       WHERE zone_id = v_zone AND category = p_category;
    END IF;

    RETURN jsonb_build_object('success', true, 'cleared', true);
  END IF;

  INSERT INTO public.city_fares (zone_id, category, base_fare_usd, is_active, updated_at)
  VALUES (v_zone, p_category, p_base_fare_usd, TRUE, NOW())
  ON CONFLICT (zone_id, category) DO UPDATE
    SET base_fare_usd = EXCLUDED.base_fare_usd,
        is_active = TRUE,
        updated_at = NOW();

  RETURN jsonb_build_object('success', true);
END;
$$;

-- ============================================================
-- 4. admin_set_city_distance_fare: km incluidos y $ por km extra
-- ============================================================
CREATE OR REPLACE FUNCTION public.admin_set_city_distance_fare(
  p_zone_id uuid,
  p_category public.vehicle_category,
  p_included_km numeric,
  p_price_per_km_usd numeric
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_role public.user_role;
  v_zone uuid := p_zone_id;
BEGIN
  SELECT role INTO v_role FROM public.profiles WHERE id = v_uid;
  IF v_role = 'encargado' THEN
    v_zone := public.caller_zone_id();
  ELSIF v_role IS DISTINCT FROM 'super_admin' THEN
    RAISE EXCEPTION 'No autorizado';
  END IF;

  IF v_zone IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.zones z
    WHERE z.id = v_zone AND z.zone_type = 'cobertura_general' AND z.is_active = TRUE
  ) THEN
    RAISE EXCEPTION 'Ciudad invalida';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.vehicle_categories c WHERE c.name = p_category AND c.is_active = TRUE
  ) THEN
    RAISE EXCEPTION 'Categoria de vehiculo no valida';
  END IF;

  IF p_included_km IS NULL OR p_price_per_km_usd IS NULL THEN
    RAISE EXCEPTION 'Faltan los km incluidos o el precio por km';
  END IF;
  IF p_included_km < 0 OR p_included_km > 100 THEN
    RAISE EXCEPTION 'Los km incluidos deben estar entre 0 y 100';
  END IF;
  IF p_price_per_km_usd < 0 OR p_price_per_km_usd > 100 THEN
    RAISE EXCEPTION 'El precio por km debe estar entre 0 y 100';
  END IF;

  -- Sin red vial cargada no se cobra por distancia: no se permite configurarlo
  IF NOT EXISTS (SELECT 1 FROM public.osm_ways w WHERE w.zone_id = v_zone) THEN
    RAISE EXCEPTION 'Esta ciudad aun no tiene la red vial cargada; no se puede configurar el cobro por distancia';
  END IF;

  PERFORM public.guard_rate_limit('admin_set_city_distance_fare', 30);

  PERFORM set_config('app.audit_action', 'SET_CITY_DISTANCE_FARE', true);

  -- Si la fila no existe se crea con base NULL (= usa la base global):
  -- configurar la distancia NO fija el precio base de la ciudad.
  INSERT INTO public.city_fares
    (zone_id, category, base_fare_usd, included_km, price_per_km_usd, is_active, updated_at)
  VALUES
    (v_zone, p_category, NULL, ROUND(p_included_km, 2), ROUND(p_price_per_km_usd, 2), TRUE, NOW())
  ON CONFLICT (zone_id, category) DO UPDATE
    SET included_km = EXCLUDED.included_km,
        price_per_km_usd = EXCLUDED.price_per_km_usd,
        is_active = TRUE,
        updated_at = NOW();

  RETURN jsonb_build_object('success', true);
END;
$$;

GRANT EXECUTE ON FUNCTION public.admin_set_city_distance_fare(uuid, public.vehicle_category, numeric, numeric)
  TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.admin_set_city_distance_fare(uuid, public.vehicle_category, numeric, numeric)
  FROM anon;

-- ============================================================
-- 5. Verificación
-- ============================================================
SELECT 'trigger de auditoría en city_fares' AS comprobacion,
       (SELECT count(*) = 1 FROM pg_trigger
         WHERE tgname = 'trg_audit_city_fares' AND NOT tgisinternal)::text AS valor
UNION ALL
SELECT 'admin_set_city_distance_fare existe para authenticated',
       (SELECT has_function_privilege('authenticated',
          'public.admin_set_city_distance_fare(uuid, vehicle_category, numeric, numeric)',
          'EXECUTE'))::text
UNION ALL
SELECT '_distance_km no falla sin red vial (fallback)',
       (public._distance_km(8.1886270, -70.8441521, 8.2257854, -70.8130116,
          (SELECT id FROM public.zones WHERE name = 'Socopó'))->>'source')::text
UNION ALL
SELECT '_city_fare_text legible',
       public._city_fare_text(1.50, 4, 0.50, true);
