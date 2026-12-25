# Cobro por distancia (ruta real) — BunRider / Ridesocopó

Cómo funciona el **extra por km** de las tarifas: distancia **real por carretera**
calculada **dentro de Postgres** con pgRouting (nada de OSRM/Google en runtime), con
**tope de km incluidos** y **precio por km** configurables por ciudad y categoría.

> Implementado en las migraciones **143–147** (14 nov 2026). Documento pensado para
> que otro chat / otra persona retome el tema sin arqueología.

---

## 1. Regla de negocio y fórmula

```
total_fare   = base + recargo_origen + recargo_destino + extra_distancia
extra        = CEIL( (km_recorrido - km_incluidos) * $/km / 0.25 ) * 0.25     (redondeo hacia ARRIBA a 0.25)
final_fare   = GREATEST(total_fare - cupón, 0)
```

- Si el recorrido **no** supera `included_km` → `extra = 0`.
- El **cupón** se sigue aplicando **después**, sobre el total (no se tocó `apply_coupon`).
- `total_fare_usd` / `final_fare_usd` ya incluyen el extra ⇒ suben también **comisión**,
  **pago al conductor** y **fee de cancelación** (todos se calculan sobre `final_fare`).
- El precio **se congela al pedir el viaje** (`rides.distance_km`,
  `rides.distance_charge_usd`). Cambiar la tarifa después no toca viajes ya pedidos o pagados.

### Regla clave (decisión de seguridad)

**El extra SOLO se cobra cuando hay ruta real (`distance_source = 'route'`).**
Si la ciudad no tiene red vial, o el origen/destino está a más de 500 m de la red, se
devuelve una distancia aproximada (`recta × 1.20`) marcada como `fallback` y
`distance_extra_usd = 0`. Así **nunca se cobra un número inventado** y el admin
recibe un aviso claro en el panel. La aproximación solo sirve para mostrar.

---

## 2. Dónde vive cada cosa

| Pieza | Qué hace |
|---|---|
| `public.osm_ways` (mig. 143) | Grafo: una fila por tramo de calle. `cost` = km del tramo, `reverse_cost` = -1 si la vía es de un solo sentido, `zone_id` = ciudad dueña del tramo. RLS activo sin políticas, `REVOKE` a `anon`/`authenticated`. |
| `public.osm_ways_vertices_pgr` | Nodos del grafo. La crea `pgr_createTopology` en el **import** (no en la migración) y el script le pone RLS, permisos cerrados + índice GIST. |
| `public._distance_km(...)` (mig. 144, guard en 145) | Interna. Devuelve `{distance_km, source}`. Busca el nodo más cercano al origen y al destino, corre `pgr_dijkstraCost` filtrando `zone_id`, o devuelve `fallback`. **No se expone a la app.** |
| `public.calculate_fare(...)` (mig. 144) | Misma firma y mismo JSON de antes + `distance_km`, `distance_extra_usd`, `included_km`, `price_per_km_usd`, `distance_source`. |
| `public.city_fares` (mig. 144) | `base_fare_usd` ahora **NULLABLE** (NULL = usa la base global), `included_km` (default 4) y `price_per_km_usd` (default 0). |
| `public.rides` (mig. 144) | `distance_km numeric(6,2)` NULL (viajes viejos) y `distance_charge_usd numeric(10,2) NOT NULL DEFAULT 0`. |
| `public.get_city_categories` (mig. 146) | Devuelve también `included_km` y `price_per_km_usd` (grant a `anon` incluido). |
| `public.get_city_fare_matrix` (mig. 146) | Devuelve también `included_km`, `price_per_km_usd` y `has_road_network`. |
| `public.get_route_distance(olat, olng, dlat, dlng)` (mig. 146) | RPC pública (anon+authenticated) para el **estimado** por tarjeta de vehículo. Devuelve `{distance_km, source}`. |
| `public.admin_set_city_fare` (mig. 145) | Base por ciudad. Ahora con rate limit, auditoría y semántica nueva: `NULL` pone la base en NULL (no borra la config de distancia); solo hace `DELETE` si la fila no aporta nada (base global + 4 km + 0 $/km). |
| `public.admin_set_city_distance_fare(p_zone_id, p_category, p_included_km, p_price_per_km_usd)` (mig. 145) | km incluidos + $/km. Solo `super_admin` o `encargado` (encargado forzado a `caller_zone_id()`), valida 0..100, rate limit 30/min, **rechaza si la ciudad no tiene red vial**. |
| Trigger `trg_audit_city_fares` (mig. 145) | **Único escritor** de auditoría de tarifas: registra TODO cambio en `city_fares` (RPC o escritura directa por REST) en `audit_logs` con `previous`/`new` legibles. |
| `public.request_ride` / `request_ride_with_proof` (mig. 147) | **Misma firma**. Guardan `distance_km` y `distance_charge_usd` desde el JSON de `calculate_fare`. |

### Auditoría (cómo se evita el duplicado)

Las RPC **no** insertan en `audit_logs`: solo hacen
`set_config('app.audit_action', 'SET_CITY_FARE' | 'SET_CITY_DISTANCE_FARE', true)` y el
**trigger** escribe la fila leyendo esa GUC. Si un admin escribe la tabla directo por
REST/SQL (las políticas RLS de `city_fares` lo permiten), el trigger lo registra como
`CITY_FARE_DIRECT_WRITE`. Resultado: **1 fila por cambio**, siempre, venga de donde venga.

Acciones nuevas: `SET_CITY_FARE`, `SET_CITY_DISTANCE_FARE`, `CITY_FARE_DIRECT_WRITE`
(etiquetadas en `src/pages/admin/AdminAuditLogs.tsx` y marcadas como sensibles).

---

## 3. Decisiones tomadas (y por qué)

| Decisión | Motivo |
|---|---|
| Ruta real con **pgRouting** (no recta, no OSRM en runtime) | Sin llamadas externas ni costo por request; el precio se calcula en el servidor y el cliente no puede manipularlo. |
| **`pgr_dijkstraCost`** en vez de `pgr_dijkstra` | Solo interesa la distancia (no el camino): menos CPU y memoria por cotización. |
| **`zone_id` en `osm_ways`** | El ruteo filtra el grafo por ciudad: cada ciudad nueva no encarece a las demás. Además da el chequeo gratis "¿esta ciudad tiene red?". |
| Fallback **recta × 1.20** | Calibrado con el viaje real `RS-065046`: recta 5.35 km vs ruta OSRM 6.21 km ⇒ factor 1.16. Solo se **muestra**; no se cobra. |
| **No cobrar** con `fallback` | Nunca cobrar una distancia inventada. Se ve en el JSON (`distance_source`) y en el panel (aviso rojo). |
| `base_fare_usd` **NULLABLE** | "Usar el precio global" ya no puede borrar la config de distancia, y configurar km/precio ya no fija la base de la ciudad. |
| **Trigger único** de auditoría con GUC | Evita 2 filas por cambio (RPC + trigger) y cubre también escrituras directas por REST. |
| `included_km`/`price_per_km_usd` con **checks 0..100** | Coherente con la validación de la RPC (defensa en profundidad). |
| **`DROP`+`CREATE`** de `get_city_categories` / `get_city_fare_matrix` | Cambian columnas de salida (`RETURNS TABLE`) ⇒ no se puede `CREATE OR REPLACE`; hay que re-`GRANT` (incluido `anon` en `get_city_categories`). |
| Redondeo **hacia arriba a 0.25** | Pedido de negocio. Implementado igual en SQL (`CEIL(... / 0.25) * 0.25`) y en `src/lib/fare.ts`, con `-1e-9` para evitar saltos por coma flotante en múltiplos exactos. |

---

## 4. Estado actual de la base (importante)

- **Socopó**: `included_km = 4` en todas las categorías y `price_per_km_usd = 0.50` en
  `moto_basica` (seed de la migración 144). **La red vial todavía NO está cargada**, así
  que hoy los viajes usan distancia aproximada y **el extra cobrado es 0**.
- **Mérida**: existe la zona pero tiene **0 barrios, 0 tarifas propias y 0 viajes**; no
  hay red vial. El panel de `CityFares` avisa en rojo y el botón de guardar km/precio queda
  deshabilitado.
- Al importar la red de Socopó, el 0.50 $/km de `moto_basica` **empieza a cobrarse solo**,
  sin tocar nada más.

---

## 5. Cómo activar / expandir a otra ciudad (checklist)

Requisito previo: la ciudad debe tener **zona de cobertura activa** y **barrios con
lat/lng** (eso ya lo necesita la app para funcionar).

1. **Importar la red vial** (una vez; se puede repetir para actualizar calles):

   ```powershell
   $env:SUPABASE_ACCESS_TOKEN = 'sbp_...'   # Personal Access Token de Supabase
   node scripts/import-osm-red-vial.mjs "Socopó"
   node scripts/import-osm-red-vial.mjs "Mérida"
   ```

   El script: lee el polígono de la zona → descarga de Overpass las calles rodables del
   bbox (única descarga externa, en tu máquina) → reemplaza atómicamente las filas de esa
   ciudad (si el SQL cabe en 1 consulta; si no, por lotes) → descarta lo que quede fuera
   del polígono → `pgr_createTopology` → RLS/índice de nodos → `ANALYZE` → **reporte**.

2. **Leer el reporte**:
   - `tramos`, `sin_nodo` (debe ser 0), `nodos`, `tam_osm_ways`, `tam_nodos`;
   - lista de **barrios a >500 m de la red** (usarían fallback ⇒ sin extra). 0–2 barrios
     rurales es normal; si salen muchos, la cobertura OSM de esa ciudad es pobre: amplía
     el polígono o revisa el bbox;
   - prueba con `RS-065046` (referencia OSRM **6.21 km**): `source` debe ser `route` y la
     distancia ≈6.2 km.

3. **Configurar la tarifa** en Admin → *Precios por ciudad* (`CityFares`): por categoría,
   "Km incluidos" y "$/km extra". Deja `$/km = 0` para no cobrar extra en esa categoría.

4. **Si algún día cambias el polígono** de la zona: **vuelve a correr el import** de esa
   ciudad (lo que quede fuera de la red no rutea y no cobra extra).

> Nota OSM: los datos son de OpenStreetMap (ODbL). La app ya muestra la atribución en los
> mapas; si se redistribuye la red vial, mantener la atribución.

### Archivos que hay que tocar (nada más)

- `supabase/migrations/143..147_*.sql` — esquema, funciones y RPCs.
- `scripts/import-osm-red-vial.mjs` — import de la red (por ciudad).
- `src/lib/fare.ts` — `distanceExtraUsd()` y `fmtKm()` (misma fórmula que el backend).
- `src/types/database.ts` — `FareCalculation`, `Ride`, `VehicleCategory`, `CityFare`, `RouteDistance`.
- `src/pages/admin/CityFares.tsx` — 2 campos + guardar + aviso de red vial.
- `src/pages/cliente/ClientHome.tsx` — `get_route_distance` cacheada + extra en tarjetas,
  resumen y `estimateTotalForCoupon()`.
- `src/components/ride/PriceBreakdown.tsx` + `TripDetailInfo.tsx` — línea
  "Recorrido extra (X km) +$Y" (solo si > 0) y sumada al **Subtotal**.
- `src/pages/admin/AdminAuditLogs.tsx` — etiquetas de las acciones nuevas.
- `supabase/verificar_distancia_por_ruta.sql` — chequeos rápidos.

---

## 6. Verificación

- **General** (sin tocar datos): correr `supabase/verificar_distancia_por_ruta.sql`.
- **Ruta real end-to-end** (no depende de la red cargada): insertar un grafo sintético
  dentro de `BEGIN … ROLLBACK` (ver el ejemplo al final de
  `supabase/verificar_distancia_por_ruta.sql`) y comprobar:
  - `_distance_km` devuelve `source = 'route'` y la suma de los tramos;
  - con `included_km = 1` y `0.50 $/km`, un recorrido de 1.70 km da
    `distance_extra_usd = 0.50` y `total_fare = 2.00` (base 1.50, barrios sin recargo).
- **Auditoría**: llamar `admin_set_city_fare` con claims de `super_admin`
  (`set_config('request.jwt.claims', ...)`) en una transacción y ver **1 sola fila** de
  `audit_logs` con acción `SET_CITY_FARE` y `previous`/`new` legibles.
- **Sin red vial**: `admin_set_city_distance_fare` debe lanzar
  "Esta ciudad aun no tiene la red vial cargada…".
- **Build**: `npm run build`.

Pruebas ya ejecutadas al implementar (14 nov 2026): pgRouting 1.70 km / 0.90 km con grafo
sintético; `calculate_fare` 1.50 + 0.50 = 2.00; auditoría 1 fila con usuario; error de red
faltante; `npm run build` OK.

---

## 7. Costos

| Concepto | Valor |
|---|---|
| Peticiones externas en runtime | **0** (el ruteo es 100 % Postgres) |
| Costo por cotización | `pgr_dijkstraCost` sobre el grafo de una ciudad (filtrado por `zone_id`) ⇒ ms |
| Llamadas nuevas del cliente | **1** `get_route_distance` por selección de destino, cacheada 10 min en memoria (`routeCache`, tope 100 claves). `calculate_fare` no cambia. |
| Almacenamiento | ~1–5 MB por ciudad pequeña (lo reporta el import). Plan Free actual: 500 MB; `rides` ~22 MB/mes. |
| Mantenimiento | re-correr el script de import de esa ciudad (manual, gratis) |

---

## 8. Rollback

- `REQUEST_RIDE` / `REQUEST_RIDE_WITH_PROOF`: recrear de 110 / 080.
- `calculate_fare`: recrear de 121. `get_city_categories` / `get_city_fare_matrix`: recrear de 087.
- `DROP FUNCTION public.admin_set_city_distance_fare(uuid, vehicle_category, numeric, numeric);`
- `DROP TRIGGER trg_audit_city_fares ON public.city_fares; DROP FUNCTION public.audit_city_fares_changes(); DROP FUNCTION public._city_fare_text(numeric,numeric,numeric,boolean);`
- `DROP FUNCTION public.get_route_distance(numeric,numeric,numeric,numeric); DROP FUNCTION public._distance_km(numeric,numeric,numeric,numeric,uuid);`
- `ALTER TABLE public.rides DROP COLUMN IF EXISTS distance_km, DROP COLUMN IF EXISTS distance_charge_usd;`
- `ALTER TABLE public.city_fares DROP COLUMN IF EXISTS included_km, DROP COLUMN IF EXISTS price_per_km_usd;` (y volver a `SET NOT NULL` en `base_fare_usd` si se revierte del todo)
- `DROP TABLE IF EXISTS public.osm_ways CASCADE; DROP EXTENSION IF EXISTS pgrouting;` (esto último solo si se abandona el ruteo).

Los viajes existentes no se tocan: los viejos quedan con `distance_km NULL` y
`distance_charge_usd = 0`, y `PriceBreakdown` no muestra la línea.

---

## 9. Para el próximo chat (pendientes / ideas)

1. **Cargar la red vial de Socopó** (hoy es el único paso que falta para que el extra
   empiece a cobrarse). Yo no pude hacerlo: mi entorno no llega a Overpass. Es correr dos
   comandos (ver §5) y revisar el reporte.
2. **Calibrar** si hace falta: si la ruta real difiere mucho de OSRM, revisar el filtro de
   `highway` del script (hoy: motorway…service) o la tolerancia de snap (500 m en
   `_distance_km`, `c_max_snap_m`).
3. **Barrios en fallback**: el reporte del import los lista. Si son clientes reales,
   ampliar el polígono o el bbox y re-importar.
4. **`included_km`/`precio` por categoría**: carro y camion_mudanza de Socopó están en 0 →
   no cobran extra hasta que el admin los configure.
5. **Viajes viejos**: si se quiere mostrar la distancia en el historial antiguo habría que
   calcularla a posteriori (no recomendado: el precio ya está pagado).
6. Si se agrega `$` o km al **panel de conductor**, recordar que `rides.distance_charge_usd`
   ya viene en `final_fare_usd` (no sumarlo dos veces).
