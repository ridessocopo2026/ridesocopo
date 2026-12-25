import type { ReactNode } from 'react'
import { fmt } from '@/lib/format'
import { fmtKm } from '@/lib/fare'

export interface PriceBreakdownProps {
  baseFare: number
  originSurcharge?: number | null
  originLabel?: string | null
  destinationSurcharge?: number | null
  destinationLabel?: string | null
  /** Km de la ruta del viaje (migración 144) */
  distanceKm?: number | null
  /** Extra por distancia (migración 144) */
  distanceCharge?: number | null
  discount?: number | null
  couponCode?: string | null
  /** Comision de la plataforma: solo para admin/conductor */
  commission?: number | null
  total: number
  totalLabel?: string
  className?: string
}

/**
 * Desglose de la tarifa de un viaje.
 *
 * Muestra SOLO las lineas que aplican (recargos > 0, recorrido extra > 0,
 * cupon > 0) para que el pasajero entienda de donde sale el total. Ejemplo:
 *
 *   Tarifa base                              2,00$
 *   Recargo sector de destino (Bumbum)      +3,00$
 *   Recorrido extra (2,21 km)               +1,25$
 *   Subtotal                                 6,25$
 *   Total a pagar                            6,25$
 *
 * Se usa en la hoja de pago (ClientHome) y en el detalle del viaje
 * (TripDetailInfo) para que ambos muestren exactamente lo mismo.
 */
export function PriceBreakdown({
  baseFare,
  originSurcharge,
  originLabel,
  destinationSurcharge,
  destinationLabel,
  distanceKm,
  distanceCharge,
  discount,
  couponCode,
  commission,
  total,
  totalLabel = 'Total a pagar',
  className = ''
}: PriceBreakdownProps) {
  const origin = Number(originSurcharge || 0)
  const destination = Number(destinationSurcharge || 0)
  const distance = Number(distanceCharge || 0)
  const km = Number(distanceKm || 0)
  const coupon = Number(discount || 0)
  const hasExtras = origin > 0 || destination > 0 || distance > 0

  const row = (label: ReactNode, value: string, valueClass = 'text-surface-700') => (
    <div className="flex justify-between gap-3">
      <span className="text-surface-500">{label}</span>
      <span className={`font-medium ${valueClass}`}>{value}</span>
    </div>
  )

  return (
    <div className={`space-y-2 text-sm ${className}`}>
      {row('Tarifa base', fmt(baseFare))}

      {origin > 0 &&
        row(
          <>Recargo sector de origen{originLabel ? ` (${originLabel})` : ''}</>,
          `+${fmt(origin)}`,
          'text-accent-700'
        )}

      {destination > 0 &&
        row(
          <>Recargo sector de destino{destinationLabel ? ` (${destinationLabel})` : ''}</>,
          `+${fmt(destination)}`,
          'text-accent-700'
        )}

      {distance > 0 &&
        row(
          <>Recorrido extra ({fmtKm(km)})</>,
          `+${fmt(distance)}`,
          'text-accent-700'
        )}

      {hasExtras && (
        <div className="flex justify-between gap-3 pt-2 border-t border-surface-100">
          <span className="text-surface-600">Subtotal</span>
          <span className="font-semibold text-surface-800">{fmt(baseFare + origin + destination + distance)}</span>
        </div>
      )}

      {coupon > 0 &&
        row(
          <>Cupón aplicado{couponCode ? ` (${couponCode})` : ''}</>,
          `-${fmt(coupon)}`,
          'text-emerald-700'
        )}

      {commission != null && row('Comisión de la app', fmt(commission))}

      <div className="flex justify-between gap-3 pt-2 border-t border-surface-200 items-baseline">
        <span className="font-semibold text-surface-800">{totalLabel}</span>
        <span className="text-2xl font-bold text-primary-600">{fmt(total)}</span>
      </div>
    </div>
  )
}