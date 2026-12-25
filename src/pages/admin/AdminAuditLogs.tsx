import { useState, useEffect, useCallback } from 'react'
import { ScrollText, Loader2, Filter, ChevronDown, ChevronUp } from 'lucide-react'
import { supabase } from '@/lib/supabase'
import { fmt } from '@/lib/format'
import { ErrorMessage } from '@/components/ui/ErrorMessage'
import { EmptyState } from '@/components/ui/EmptyState'
import { SkeletonList } from '@/components/ui/Skeleton'
import { AppLogo } from '@/components/ui/AppLogo'

interface AuditItem {
  id: string
  action: string
  entity_type: string | null
  entity_id: string | null
  details: Record<string, unknown> | null
  fecha: string
  usuario: string | null
  usuario_email: string | null
}

interface AuditResponse {
  total: number
  items: AuditItem[]
}

const actionLabels: Record<string, string> = {
  SET_USER_ROLE: 'Cambio de rol',
  BLOCK_USER: 'Cuenta bloqueada',
  UNBLOCK_USER: 'Cuenta reactivada',
  PAUSE_USER: 'Cuenta pausada',
  DELETE_USER: 'Cuenta eliminada',
  APPROVE_RIDE_PROOF: 'Comprobante de viaje',
  APPROVE_RECHARGE: 'Recarga de billetera',
  APPROVE_PAYOUT: 'Liquidación aprobada/rechazada',
  ADMIN_PAY_DRIVER: 'Pago de plataforma a conductor',
  ADMIN_PAY_DRIVER_MANUAL: 'Pago manual a conductor',
  ADJUST_DRIVER_DEBT: 'Ajuste de deuda de conductor',
  SET_CASH_OPENING_BALANCE: 'Fondo de caja inicial',
  CLEANUP_TEST_DATA: 'Limpieza de datos de prueba',
  SET_ZONE_SUPPORT: 'Soporte de ciudad',
  REVIEW_DRIVER: 'Revisión de conductor',
  REVIEW_AVATAR: 'Cambio de foto de perfil',
  REVIEW_DRIVER_CHANGE: 'Corrección de datos del conductor',
  SET_AVATAR: 'Foto de perfil de cliente actualizada',
  CATEGORY_CREATE: 'Tipo de vehículo creado',
  CATEGORY_UPDATE: 'Tipo de vehículo editado',
  CATEGORY_DELETE: 'Tipo de vehículo eliminado',
  RESOLVE_INCIDENT: 'Resolución de incidente',
  PROCESS_REFUND: 'Reembolso procesado',
  PROMOTE_SUPER_ADMIN: 'Promoción a admin',
  REQUEST_RIDE: 'Solicitud de viaje',
  REQUEST_RIDE_WITH_PROOF: 'Viaje con comprobante',
  ACCEPT_RIDE: 'Viaje aceptado',
  RIDE_STARTED: 'Viaje iniciado',
  CONFIRM_RIDE_COMPLETION: 'Viaje completado',
  CANCEL_RIDE: 'Viaje cancelado',
  DELETE_DUPLICATE_DRIVER_ACCOUNT: 'Cuenta duplicada eliminada',
  APPROVE_CANCELLATION_CHARGE: 'Cargo por cancelación cobrado',
  WAIVE_CANCELLATION_CHARGE: 'Cargo por cancelación eximido',
  FIX_CANCELLATION_COMPENSATION: 'Corrección de compensación',
  REVERSE_DRIVER_COMPENSATION: 'Reversión de compensación al conductor',
  VOID_PHANTOM_REFUND: 'Anulación de reembolso inexistente',
  SEND_BROADCAST: 'Notificación masiva',
  CLEANUP_OLD_DATA: 'Limpieza de datos',
  SAVE_LEGAL_PAGE: 'Página legal',
  SET_CITY_FARE: 'Tarifa base por ciudad',
  SET_CITY_DISTANCE_FARE: 'Tarifa por distancia (km y $/km)',
  CITY_FARE_DIRECT_WRITE: 'Cambio directo de tarifa',
  MIGRATION_SEED: 'Seed de tarifa (migración)'
}

// Acciones sensibles (rol/dinero) resaltadas para el admin
const sensitiveActions = new Set([
  'SET_USER_ROLE',
  'BLOCK_USER',
  'UNBLOCK_USER',
  'PAUSE_USER',
  'DELETE_USER',
  'APPROVE_RIDE_PROOF',
  'APPROVE_RECHARGE',
  'APPROVE_PAYOUT',
  'ADMIN_PAY_DRIVER',
  'ADMIN_PAY_DRIVER_MANUAL',
  'ADJUST_DRIVER_DEBT',
  'SET_CASH_OPENING_BALANCE',
  'REVIEW_DRIVER',
  'REVIEW_AVATAR',
  'REVIEW_DRIVER_CHANGE',
  'CATEGORY_CREATE',
  'CATEGORY_UPDATE',
  'CATEGORY_DELETE',
  'RESOLVE_INCIDENT',
  'PROCESS_REFUND',
  'FIX_CANCELLATION_COMPENSATION',
  'REVERSE_DRIVER_COMPENSATION',
  'VOID_PHANTOM_REFUND',
  'PROMOTE_SUPER_ADMIN',
  'SEND_BROADCAST',
  'SET_CITY_FARE',
  'SET_CITY_DISTANCE_FARE',
  'CITY_FARE_DIRECT_WRITE'
])

// ============================================================
// Detalles legibles (en vez de JSON crudo)
// ============================================================
const LABELS: Record<string, string> = {
  fare: 'Tarifa',
  final_fare: 'Tarifa final',
  commission: 'Comisión',
  app_credit: 'Crédito app',
  cash_received: 'Efectivo recibido',
  payment_method: 'Método de pago',
  reference: 'Referencia',
  previous_balance: 'Saldo anterior',
  new_balance: 'Saldo nuevo',
  previous: 'Valor anterior',
  new: 'Valor nuevo',
  source: 'Origen',
  fee: 'Cargo',
  at_fault: 'Culpable',
  compensation: 'Compensación',
  refunded_commission: 'Comisión devuelta',
  reimbursement_status: 'Estado de reembolso',
  approved: 'Aprobado',
  reason: 'Motivo',
  count: 'Destinatarios',
  target: 'Destino',
  title: 'Título',
  both_confirmed: 'Ambos confirmaron',
  proof_required: 'Requiere comprobante',
  wallet_debited: 'Se debitó la billetera',
  driver_id: 'Conductor',
  client_id: 'Cliente',
  user_id: 'Usuario',
  ride_id: 'Viaje',
  incident_id: 'Incidente',
  zone_id: 'Ciudad',
  status: 'Estado',
  proof_status: 'Estado del comprobante',
  dispute: 'Disputa',
  type: 'Tipo',
  from_role: 'Rol anterior',
  from_zone: 'Ciudad anterior',
  to_role: 'Rol nuevo',
  to_zone: 'Ciudad nueva',
  from_phone: 'Teléfono anterior',
  to_phone: 'Teléfono nuevo',
  amount_usd: 'Monto',
  penalty: 'Penalización',
  refund_client: 'Reembolso al cliente',
  compensate_driver: 'Compensación al conductor',
  suggested_compensation: 'Compensación sugerida',
  compensation_reversed: 'Compensación revertida',
  amount_reversed: 'Monto revertido',
  charge_approved: 'Cargo aprobado',
  charge_waived: 'Cargo eximido',
  cancelled: 'Viaje cancelado',
  notifications: 'Notificaciones',
  outbox: 'Cola de push',
  audit_logs: 'Auditoría',
  proofs: 'Comprobantes',
  entity_id: 'Entidad',
  category: 'Categoría',
  operation: 'Operación',
  included_km: 'Km incluidos',
  price_per_km_usd: 'Precio por km'
}

const MONEY_KEYS = new Set([
  'fare', 'final_fare', 'commission', 'app_credit', 'cash_received',
  'fee', 'compensation', 'penalty', 'refund_client', 'compensate_driver', 'amount_usd',
  'previous_balance', 'new_balance'
])

const ID_KEYS = new Set(['driver_id', 'client_id', 'user_id', 'ride_id', 'incident_id', 'zone_id', 'entity_id'])

const ENUMS: Record<string, Record<string, string>> = {
  payment_method: { billetera: 'Billetera', efectivo: 'Efectivo', pago_movil: 'Pago Móvil', zelle: 'Zelle' },
  at_fault: { cliente: 'Cliente', conductor: 'Conductor', plataforma: 'Plataforma', ninguno: 'Ninguno' },
  reimbursement_status: { auto_completado: 'Auto completado', pendiente_manual: 'Pendiente manual', no_aplica: 'No aplica' },
  status: {
    buscando: 'Buscando', aceptada: 'Aceptada', en_ruta: 'En ruta',
    completada: 'Completada', cancelada: 'Cancelada', incidente: 'Incidente',
    resuelto: 'Resuelto', pendiente: 'Pendiente', aprobado: 'Aprobado',
    rechazado: 'Rechazado', completado: 'Completado'
  },
  proof_status: { pendiente: 'Pendiente', aprobado: 'Aprobado', rechazado: 'Rechazado' },
  role: { cliente: 'Pasajero', conductor: 'Conductor', encargado: 'Encargado', super_admin: 'Admin' }
}

function formatValue(key: string, value: unknown): string {
  if (value === null || value === undefined) return '—'
  if (typeof value === 'boolean') return value ? 'Sí' : 'No'
  if (typeof value === 'number') {
    if (MONEY_KEYS.has(key)) return fmt(value)
    return String(value)
  }
  if (typeof value === 'string') {
    if (ID_KEYS.has(key) && /^[0-9a-f]{8}-/i.test(value)) return value.slice(0, 8)
    const enumMap = ENUMS[key]
    if (enumMap && enumMap[value]) return enumMap[value]
    return value
  }
  return JSON.stringify(value)
}

function DetailPanel({ details }: { details: Record<string, unknown> | null }) {
  const [showRaw, setShowRaw] = useState(false)
  const entries = Object.entries(details ?? {})
  if (entries.length === 0) {
    return <p className="mt-2 text-[10px] text-surface-400">Sin detalles</p>
  }
  return (
    <div className="mt-2">
      <div className="mb-1">
        <button
          onClick={() => setShowRaw((v) => !v)}
          className="text-[10px] text-primary-600 hover:underline"
          title={showRaw ? 'Ver formato legible' : 'Ver JSON crudo'}
        >
          {showRaw ? 'Ver legible' : 'Ver JSON'}
        </button>
      </div>
      {showRaw ? (
        <pre className="text-[10px] bg-surface-50 rounded-lg p-2 text-surface-600 overflow-x-auto whitespace-pre-wrap break-words max-w-[320px]">
          {JSON.stringify(details ?? {}, null, 2)}
        </pre>
      ) : (
        <div className="bg-surface-50 rounded-lg p-2 space-y-1 max-w-[320px]">
          {entries.map(([k, v]) => (
            <div key={k} className="flex justify-between gap-2 text-[11px]">
              <span className="text-surface-400 flex-shrink-0">{LABELS[k] || k}</span>
              <span className="text-surface-700 font-medium text-right break-words">{formatValue(k, v)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export function AdminAuditLogs() {
  const [items, setItems] = useState<AuditItem[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [page, setPage] = useState(0)
  const [pageSize] = useState(25)
  const [expanded, setExpanded] = useState<Set<string>>(new Set())

  // Filtro por acción
  const [actionInput, setActionInput] = useState('')
  const [appliedAction, setAppliedAction] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const { data, error } = await supabase.rpc('get_audit_logs', {
        p_action: appliedAction || null,
        p_user_id: null,
        p_fecha_desde: null,
        p_fecha_hasta: null,
        p_limit: pageSize,
        p_offset: page * pageSize
      })
      if (error) throw error
      const res = data as AuditResponse
      setItems(res.items || [])
      setTotal(res.total || 0)
    } catch (err: any) {
      setError(err.message)
    } finally {
      setLoading(false)
    }
  }, [appliedAction, page, pageSize])

  useEffect(() => {
    load()
  }, [load])

  const handleApply = () => {
    setPage(0)
    setAppliedAction(actionInput)
  }

  const totalPages = Math.max(1, Math.ceil(total / pageSize))

  const toggleDetail = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  return (
    <div className="min-h-screen bg-surface-50 pb-24">
      <div className="bg-white border-b border-surface-100 px-6 py-4">
        <div className="flex items-center gap-3">
          <AppLogo />
          <div>
            <h1 className="text-lg font-bold text-surface-800">Auditoría</h1>
            <p className="text-xs text-surface-500">Registro de acciones sensibles del sistema</p>
          </div>
        </div>
      </div>

      <div className="max-w-4xl mx-auto px-4 py-6">
        {error && <ErrorMessage message={error} onDismiss={() => setError('')} />}

        <div className="card p-4 space-y-3">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <div>
              <label className="label">Acción</label>
              <select className="input" value={actionInput} onChange={(e) => setActionInput(e.target.value)}>
                <option value="">Todas</option>
                {Object.entries(actionLabels).map(([key, label]) => (
                  <option key={key} value={key}>{label}</option>
                ))}
              </select>
            </div>
            <div className="md:col-span-2 flex items-end justify-between">
              <p className="text-xs text-surface-400">
                <Filter className="w-3 h-3 inline mr-1" />
                {total} registros
              </p>
              <button onClick={handleApply} className="btn-primary text-sm px-4 py-2" disabled={loading}>
                {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Filtrar'}
              </button>
            </div>
          </div>
        </div>

        {loading ? (
          <SkeletonList count={5} />
        ) : items.length === 0 ? (
          <EmptyState
            icon={<ScrollText className="w-8 h-8" />}
            title="Sin registros"
            description="No hay registros que coincidan con el filtro"
          />
        ) : (
          <div className="card overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="bg-surface-50 text-left text-xs text-surface-500 uppercase">
                    <th className="px-4 py-3">Fecha</th>
                    <th className="px-4 py-3">Quién</th>
                    <th className="px-4 py-3">Acción</th>
                    <th className="px-4 py-3">Detalle</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((a) => {
                    const isSensitive = sensitiveActions.has(a.action)
                    const isOpen = expanded.has(a.id)
                    return (
                      <tr key={a.id} className="border-t border-surface-100 hover:bg-surface-50/50 align-top">
                        <td className="px-4 py-3 whitespace-nowrap text-xs text-surface-500">
                          {new Date(a.fecha).toLocaleString('es-VE', {
                            day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit'
                          })}
                        </td>
                        <td className="px-4 py-3">
                          <p className="font-medium text-surface-700 text-xs">{a.usuario || 'Sistema'}</p>
                          {a.usuario_email && <p className="text-[10px] text-surface-400">{a.usuario_email}</p>}
                        </td>
                        <td className="px-4 py-3">
                          <span className={`text-xs px-2 py-1 rounded-full ${isSensitive ? 'badge-danger' : 'badge-info'}`}>
                            {actionLabels[a.action] || a.action}
                          </span>
                        </td>
                        <td className="px-4 py-3">
                          <button
                            onClick={() => toggleDetail(a.id)}
                            className="btn-outline text-xs px-2 py-1"
                            title={isOpen ? 'Ocultar detalle' : 'Ver detalle'}
                          >
                            {isOpen ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                            {isOpen ? ' Ocultar' : ' Ver'}
                          </button>
                          {isOpen && (
                            <DetailPanel details={a.details} />
                          )}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>

            <div className="flex items-center justify-between px-4 py-3 border-t border-surface-100">
              <button
                className="btn-outline text-xs px-3 py-1.5"
                disabled={page === 0}
                onClick={() => setPage(page - 1)}
              >
                ← Anterior
              </button>
              <span className="text-xs text-surface-500">
                Página {page + 1} de {totalPages} • {total} registros
              </span>
              <button
                className="btn-outline text-xs px-3 py-1.5"
                disabled={page + 1 >= totalPages}
                onClick={() => setPage(page + 1)}
              >
                Siguiente →
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

