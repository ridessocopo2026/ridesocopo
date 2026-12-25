/**
 * Reglas de cobro por distancia (migraciones 144-147).
 *
 * Deben coincidir EXACTAMENTE con `calculate_fare` en el backend:
 *   extra = CEIL( (km_recorrido - km_incluidos) * $/km / 0.25 ) * 0.25
 * (redondeo hacia ARRIBA a múltiplos de 0.25; 0 si no supera los incluidos)
 *
 * Esto es solo para mostrar el ESTIMADO por tarjeta de vehículo: el precio
 * que se cobra lo calcula siempre el servidor (calculate_fare).
 */

/** Km incluidos por defecto cuando la ciudad/categoría no tiene config. */
export const DEFAULT_INCLUDED_KM = 4
/** Precio por km por defecto (0 = no se cobra extra por distancia). */
export const DEFAULT_PRICE_PER_KM_USD = 0
/** Escalón de redondeo del extra (hacia arriba). */
export const DISTANCE_STEP_USD = 0.25

/**
 * Extra por distancia en USD, con la misma fórmula y el mismo redondeo que
 * el backend. Devuelve 0 si no se superan los km incluidos o si el precio
 * por km es 0.
 */
export function distanceExtraUsd(
  distanceKm: number | null | undefined,
  includedKm: number | null | undefined,
  pricePerKmUsd: number | null | undefined
): number {
  const km = Number(distanceKm || 0)
  const included = includedKm == null ? DEFAULT_INCLUDED_KM : Number(includedKm)
  const price = pricePerKmUsd == null ? DEFAULT_PRICE_PER_KM_USD : Number(pricePerKmUsd)

  if (!(km > included) || !(price > 0)) return 0

  const raw = (km - included) * price
  // El -1e-9 evita que un múltiplo exacto salte de escalón por coma flotante
  // (0.5 / 0.25 = 2.0000000000000004 en JavaScript).
  const steps = Math.ceil(raw / DISTANCE_STEP_USD - 1e-9)
  return Math.round(steps * DISTANCE_STEP_USD * 100) / 100
}

/** Kilómetros legibles en estilo venezolano: "6,21 km" / "4 km". */
export function fmtKm(km: number | null | undefined): string {
  const v = Number(km || 0)
  return `${v.toFixed(2).replace(/\.?0+$/, '').replace('.', ',')} km`
}
